//! The capture file Valve Oil's Klipper module writes while a tool records (`.vost`, version 1).
//!
//! A sequence of records, each one line of JSON ending in `\n`, a sample record followed by its samples:
//! - first: `{"format": "vo-shaketune-capture", "version": 1, "tool": ..., "created": ..., "params": {...}}`
//! - samples: `{"m": "<measurement>", "n": <count>}` and `count` × (time, x, y, z) as little-endian f64
//! - a vibrations pass's constant-speed window, in print time: `{"m": "<measurement>", "cruise": [t0, t1]}`, one
//!   record per pass
//! - an axes map move's rest windows before and after it, in print time:
//!   `{"m": "<measurement>", "rest": [[t0, t1], [t2, t3]]}`
//! - the moves Klipper planned during an input shaper test: `{"m": "<measurement>", "moves": <count>, "bytes": <count
//!   × 56>, "fields": [...]}` and `count` × (print_time, move_t, start_v, accel, x_r, y_r, z_r) as little-endian f64
//! - the accelerometer's clock translation at a batch: `{"m": "<measurement>", "timebase": [time, chip clock, s/tick]}`
//! - last: `{"end": true}`
//!
//! A capture without cruise, rest, moves or timebase records analyzes as captures did before they existed. A record
//! of another kind is skipped, with the payload its `bytes` gives.
//!
//! Reading indexes the records first and loads one measurement's samples when asked, so an analysis holds only the
//! measurements it is working on.

use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};

use serde_json::Value;

use super::frf::Move;

pub const FORMAT: &str = "vo-shaketune-capture";
pub const VERSION: u64 = 1;
const SAMPLE_BYTES: u64 = 32;
const MOVE_BYTES: u64 = 56;
/// A moves record's fields, in order.
const MOVE_FIELDS: [&str; 7] = ["print_time", "move_t", "start_v", "accel", "x_r", "y_r", "z_r"];
const MAX_HEADER: usize = 4 << 20;
const MAX_RECORD: usize = 64 << 10;

pub trait Source: Read + Seek {}
impl<T: Read + Seek> Source for T {}

/// One measurement's samples, a column each.
#[derive(Debug, Default, Clone)]
pub struct Samples {
    pub t: Vec<f64>,
    pub x: Vec<f64>,
    pub y: Vec<f64>,
    pub z: Vec<f64>,
}

impl Samples {
    pub fn len(&self) -> usize {
        self.t.len()
    }
}

/// A window of print time, (start, end).
pub type Window = (f64, f64);

struct Measurement {
    name: String,
    /// (offset of the first sample, sample count) of each record
    chunks: Vec<(u64, u64)>,
    cruise: Vec<Window>,
    rest: Vec<Window>,
    /// (offset of the first move, move count) of each moves record
    moves: Vec<(u64, u64)>,
    timebase: Vec<[f64; 3]>,
}

impl Measurement {
    fn new(name: &str) -> Measurement {
        Measurement {
            name: name.to_string(),
            chunks: Vec::new(),
            cruise: Vec::new(),
            rest: Vec::new(),
            moves: Vec::new(),
            timebase: Vec::new(),
        }
    }
}

fn window(value: &Value) -> Option<Window> {
    let pair = value.as_array()?;
    let (start, end) = match pair.as_slice() {
        [a, b] => (a.as_f64()?, b.as_f64()?),
        _ => return None,
    };
    (start.is_finite() && end.is_finite() && start < end).then_some((start, end))
}

pub struct Capture {
    pub tool: String,
    pub created: String,
    pub params: Value,
    measurements: Vec<Measurement>,
    source: BufReader<Box<dyn Source>>,
}

impl Capture {
    pub fn open(source: Box<dyn Source>) -> Result<Capture, String> {
        Capture::open_as(source, FORMAT, "a Shake&Tune capture")
    }

    /// A capture in this record format with another `format` (and version 1), such as phase correction's.
    pub fn open_as(source: Box<dyn Source>, format: &str, what: &str) -> Result<Capture, String> {
        let mut reader = BufReader::new(source);
        let header = read_line(&mut reader, MAX_HEADER)?.ok_or("The capture is empty.")?;
        if header.get("format").and_then(Value::as_str) != Some(format) {
            return Err(format!("The file isn't {what}."));
        }
        if header.get("version").and_then(Value::as_u64) != Some(VERSION) {
            return Err("The capture's version isn't one this analysis reads.".into());
        }
        let tool = header
            .get("tool")
            .and_then(Value::as_str)
            .ok_or("The capture names no tool.")?
            .to_string();
        let created = header.get("created").and_then(Value::as_str).unwrap_or("").to_string();
        let params = header
            .get("params")
            .cloned()
            .unwrap_or(Value::Object(Default::default()));
        if !params.is_object() {
            return Err("The capture's parameters aren't an object.".into());
        }
        let mut measurements: Vec<Measurement> = Vec::new();
        let mut ended = false;
        while let Some(record) = read_line(&mut reader, MAX_RECORD)? {
            if record.get("end").and_then(Value::as_bool) == Some(true) {
                ended = true;
                break;
            }
            let name = record
                .get("m")
                .and_then(Value::as_str)
                .ok_or("A capture record names no measurement.")?;
            let index = match measurements.iter().position(|m| m.name == name) {
                Some(i) => i,
                None => {
                    measurements.push(Measurement::new(name));
                    measurements.len() - 1
                }
            };
            if let Some(cruise) = record.get("cruise") {
                let cruise = window(cruise).ok_or("A capture's cruise record isn't a window of two times.")?;
                measurements[index].cruise.push(cruise);
                continue;
            }
            if let Some(rest) = record.get("rest") {
                let rest = rest
                    .as_array()
                    .map(|windows| windows.iter().map(window).collect::<Option<Vec<Window>>>())
                    .and_then(|w| w.filter(|w| w.len() == 2))
                    .ok_or("A capture's rest record isn't two windows of two times.")?;
                measurements[index].rest = rest;
                continue;
            }
            if let Some(timebase) = record.get("timebase") {
                let timebase = timebase
                    .as_array()
                    .and_then(|v| v.iter().map(Value::as_f64).collect::<Option<Vec<f64>>>())
                    .and_then(|v| <[f64; 3]>::try_from(v).ok())
                    .ok_or("A capture's timebase record isn't three numbers.")?;
                measurements[index].timebase.push(timebase);
                continue;
            }
            let declared = record.get("bytes").and_then(Value::as_u64);
            let mut moves = record.get("moves").and_then(Value::as_u64);
            if moves.is_some() {
                let fields: Option<Vec<&str>> = record
                    .get("fields")
                    .and_then(Value::as_array)
                    .map(|f| f.iter().filter_map(Value::as_str).collect());
                if fields.as_deref() != Some(&MOVE_FIELDS[..]) {
                    // Moves with other fields: skipped, so only the response is lost.
                    moves = None;
                }
            }
            let (count, unit, keep) = match (moves, record.get("n").and_then(Value::as_u64)) {
                (Some(count), _) => (count, MOVE_BYTES, true),
                (None, Some(count)) if record.get("moves").is_none() => (count, SAMPLE_BYTES, true),
                // A record this analysis doesn't read: its payload, if any, skipped by its byte length.
                _ => (
                    declared.unwrap_or_else(|| record.get("moves").and_then(Value::as_u64).unwrap_or(0) * MOVE_BYTES),
                    1,
                    false,
                ),
            };
            let offset = reader.stream_position().map_err(|e| e.to_string())?;
            let bytes = count.checked_mul(unit).ok_or("A capture record is too long.")?;
            let end = offset.checked_add(bytes).ok_or("A capture record is too long.")?;
            let size = reader.seek(SeekFrom::End(0)).map_err(|e| e.to_string())?;
            if end > size {
                return Err("The capture is incomplete: its recording stopped partway.".into());
            }
            reader.seek(SeekFrom::Start(end)).map_err(|e| e.to_string())?;
            if !keep {
                continue;
            }
            if moves.is_some() {
                measurements[index].moves.push((offset, count));
            } else {
                measurements[index].chunks.push((offset, count));
            }
        }
        if !ended {
            return Err("The capture is incomplete: its recording stopped partway.".into());
        }
        Ok(Capture {
            tool,
            created,
            params,
            measurements,
            source: reader,
        })
    }

    /// Names of the measurements with samples, in the order they were first recorded.
    pub fn names(&self) -> Vec<String> {
        self.measurements
            .iter()
            .filter(|m| !m.chunks.is_empty())
            .map(|m| m.name.clone())
            .collect()
    }

    fn measurement(&self, name: &str) -> Option<&Measurement> {
        self.measurements.iter().find(|m| m.name == name)
    }

    /// The constant-speed windows of a measurement's passes, in the order recorded. Empty when the capture has none.
    pub fn cruise(&self, name: &str) -> Vec<Window> {
        self.measurement(name).map(|m| m.cruise.clone()).unwrap_or_default()
    }

    /// The rest windows before and after a measurement's move, or None when the capture has none.
    pub fn rest(&self, name: &str) -> Option<[Window; 2]> {
        match self.measurement(name).map(|m| m.rest.as_slice()) {
            Some(&[before, after]) => Some([before, after]),
            _ => None,
        }
    }

    /// The accelerometer's clock translations (time base, chip clock, seconds per tick) recorded with a
    /// measurement, in order. Empty when the capture has none.
    pub fn timebase(&self, name: &str) -> Vec<[f64; 3]> {
        self.measurement(name).map(|m| m.timebase.clone()).unwrap_or_default()
    }

    /// The moves Klipper planned during a measurement, oldest first. Empty when the capture has none.
    pub fn moves(&mut self, name: &str) -> Result<Vec<Move>, String> {
        let chunks = self.measurement(name).map(|m| m.moves.clone()).unwrap_or_default();
        let mut moves = Vec::new();
        let mut row = [0u8; MOVE_BYTES as usize];
        for (offset, count) in chunks {
            self.source.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
            for _ in 0..count {
                self.source
                    .read_exact(&mut row)
                    .map_err(|_| "The capture is incomplete.".to_string())?;
                let values: Vec<f64> = row
                    .chunks_exact(8)
                    .map(|b| f64::from_le_bytes(b.try_into().unwrap()))
                    .collect();
                if values.iter().any(|v| !v.is_finite()) {
                    return Err(format!("Measurement {name}'s moves hold a value that isn't a number."));
                }
                moves.push(Move::from_row(&values));
            }
        }
        Ok(moves)
    }

    pub fn load(&mut self, name: &str) -> Result<Samples, String> {
        let chunks = match self.measurement(name) {
            Some(m) if !m.chunks.is_empty() => m.chunks.clone(),
            _ => return Err(format!("The capture has no measurement {name}.")),
        };
        let total: u64 = chunks.iter().map(|c| c.1).sum();
        let total = usize::try_from(total).map_err(|_| "A measurement is too long.")?;
        let mut samples = Samples {
            t: Vec::with_capacity(total),
            x: Vec::with_capacity(total),
            y: Vec::with_capacity(total),
            z: Vec::with_capacity(total),
        };
        let mut buffer = vec![0u8; 32 * 4096];
        for (offset, count) in chunks {
            self.source.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
            let mut left = count as usize;
            while left > 0 {
                let take = left.min(4096);
                let bytes = &mut buffer[..take * 32];
                self.source
                    .read_exact(bytes)
                    .map_err(|_| "The capture is incomplete.".to_string())?;
                for sample in bytes.chunks_exact(32) {
                    let value = |i: usize| f64::from_le_bytes(sample[i * 8..i * 8 + 8].try_into().unwrap());
                    samples.t.push(value(0));
                    samples.x.push(value(1));
                    samples.y.push(value(2));
                    samples.z.push(value(3));
                }
                left -= take;
            }
        }
        if samples
            .t
            .iter()
            .chain(&samples.x)
            .chain(&samples.y)
            .chain(&samples.z)
            .any(|v| !v.is_finite())
        {
            return Err(format!("Measurement {name} holds a value that isn't a number."));
        }
        Ok(samples)
    }
}

fn read_line(reader: &mut BufReader<Box<dyn Source>>, limit: usize) -> Result<Option<Value>, String> {
    let mut line = Vec::new();
    let read = reader
        .by_ref()
        .take(limit as u64 + 1)
        .read_until(b'\n', &mut line)
        .map_err(|e| e.to_string())?;
    if read == 0 {
        return Ok(None);
    }
    if line.last() != Some(&b'\n') {
        if line.len() > limit {
            return Err("A capture record is too long.".into());
        }
        return Err("The capture is incomplete: its recording stopped partway.".into());
    }
    serde_json::from_slice(&line)
        .map(Some)
        .map_err(|_| "The capture holds a record that isn't JSON.".into())
}

/// A moves record of `moves`, appended to a capture's bytes for tests.
#[cfg(test)]
pub fn write_moves(out: &mut Vec<u8>, name: &str, moves: &[Move]) {
    let header = serde_json::json!({"m": name, "moves": moves.len(), "fields": MOVE_FIELDS});
    out.extend_from_slice(header.to_string().as_bytes());
    out.push(b'\n');
    for m in moves {
        let [x, y, z] = m.axes_r;
        for v in [m.print_time, m.move_t, m.start_v, m.accel, x, y, z] {
            out.extend_from_slice(&v.to_le_bytes());
        }
    }
}

/// A capture's bytes, for tests and the reference cases.
#[cfg(test)]
pub fn write(tool: &str, params: &Value, measurements: &[(String, Samples)], end: bool) -> Vec<u8> {
    write_with(tool, params, measurements, &[], end)
}

/// A capture's bytes with `records` (cruise or rest records) after the samples.
#[cfg(test)]
pub fn write_with(
    tool: &str,
    params: &Value,
    measurements: &[(String, Samples)],
    records: &[Value],
    end: bool,
) -> Vec<u8> {
    let mut out = Vec::new();
    let header = serde_json::json!({"format": FORMAT, "version": VERSION, "tool": tool,
        "created": "2026-12-06T21:30:00", "params": params});
    out.extend_from_slice(header.to_string().as_bytes());
    out.push(b'\n');
    for (name, s) in measurements {
        // Two records per measurement, as batches arrive
        let half = s.len() / 2;
        for range in [0..half, half..s.len()] {
            out.extend_from_slice(serde_json::json!({"m": name, "n": range.len()}).to_string().as_bytes());
            out.push(b'\n');
            for i in range {
                for v in [s.t[i], s.x[i], s.y[i], s.z[i]] {
                    out.extend_from_slice(&v.to_le_bytes());
                }
            }
        }
    }
    for record in records {
        out.extend_from_slice(record.to_string().as_bytes());
        out.push(b'\n');
    }
    if end {
        out.extend_from_slice(b"{\"end\": true}\n");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn samples(n: usize, base: f64) -> Samples {
        let mut s = Samples::default();
        for i in 0..n {
            s.t.push(i as f64);
            s.x.push(base + i as f64);
            s.y.push(-(i as f64));
            s.z.push(9810.);
        }
        s
    }

    #[test]
    fn reads_measurements_from_their_records() {
        let bytes = write(
            "belts",
            &serde_json::json!({"kinematics": "corexy"}),
            &[("A".into(), samples(5, 0.)), ("B".into(), samples(3, 100.))],
            true,
        );
        let mut capture = Capture::open(Box::new(Cursor::new(bytes))).unwrap();
        assert_eq!(capture.tool, "belts");
        assert_eq!(capture.names(), ["A", "B"]);
        let b = capture.load("B").unwrap();
        assert_eq!(b.x, [100., 101., 102.]);
        assert_eq!(capture.load("A").unwrap().y, [0., -1., -2., -3., -4.]);
    }

    #[test]
    fn reads_cruise_and_rest_windows() {
        let records = [
            serde_json::json!({"m": "C", "cruise": [1.0, 2.0]}),
            serde_json::json!({"m": "A", "cruise": [0.5, 1.5]}),
            serde_json::json!({"m": "A", "cruise": [2.5, 3.5]}),
            serde_json::json!({"m": "B", "rest": [[0.0, 0.4], [1.6, 2.0]]}),
        ];
        let bytes = write_with(
            "vibrations",
            &serde_json::json!({}),
            &[("A".into(), samples(5, 0.)), ("B".into(), samples(3, 100.))],
            &records,
            true,
        );
        let mut capture = Capture::open(Box::new(Cursor::new(bytes))).unwrap();
        // A measurement with windows and no samples isn't one to analyze
        assert_eq!(capture.names(), ["A", "B"]);
        assert_eq!(capture.cruise("A"), [(0.5, 1.5), (2.5, 3.5)]);
        assert!(capture.cruise("B").is_empty());
        assert_eq!(capture.rest("B"), Some([(0.0, 0.4), (1.6, 2.0)]));
        assert_eq!(capture.rest("A"), None);
        assert!(capture.load("C").is_err());
        assert_eq!(capture.load("A").unwrap().len(), 5);
    }

    #[test]
    fn refuses_malformed_windows() {
        for record in [
            serde_json::json!({"m": "A", "cruise": [2.0, 1.0]}),
            serde_json::json!({"m": "A", "cruise": [1.0]}),
            serde_json::json!({"m": "A", "rest": [[0.0, 1.0]]}),
        ] {
            let measurements = [("A".to_string(), samples(5, 0.))];
            let bytes = write_with("axes_map", &serde_json::json!({}), &measurements, &[record], true);
            assert!(Capture::open(Box::new(Cursor::new(bytes))).is_err());
        }
    }

    #[test]
    fn refuses_an_incomplete_capture() {
        let bytes = write("belts", &serde_json::json!({}), &[("A".into(), samples(5, 0.))], false);
        let error = Capture::open(Box::new(Cursor::new(bytes.clone()))).err().unwrap();
        assert!(error.contains("incomplete"), "{error}");
        let mut cut = write("belts", &serde_json::json!({}), &[("A".into(), samples(5, 0.))], true);
        cut.truncate(bytes.len() - 40);
        assert!(Capture::open(Box::new(Cursor::new(cut))).is_err());
        assert!(Capture::open(Box::new(Cursor::new(b"{\"format\": \"other\"}\n".to_vec()))).is_err());
    }

    #[test]
    fn reads_moves_and_timebase_records() {
        let mut bytes = write_with(
            "input_shaper",
            &serde_json::json!({}),
            &[("X".into(), samples(4, 0.))],
            &[serde_json::json!({"m": "X", "timebase": [10.5, 4000, 0.000625]})],
            false,
        );
        let rows: [[f64; 7]; 2] = [
            [10., 0.005, 0., 3000., 1., 0., 0.],
            [10.005, 0.005, 15., -3000., 1., 0., 0.],
        ];
        for row in &rows {
            write_moves(&mut bytes, "X", &[Move::from_row(row)]);
        }
        bytes.extend_from_slice(b"{\"end\": true}\n");
        let mut capture = Capture::open(Box::new(Cursor::new(bytes))).unwrap();
        assert_eq!(capture.names(), ["X"]);
        let moves = capture.moves("X").unwrap();
        assert_eq!(moves, rows.iter().map(|r| Move::from_row(r)).collect::<Vec<_>>());
        assert_eq!(capture.timebase("X"), [[10.5, 4000., 0.000625]]);
        assert_eq!(capture.load("X").unwrap().len(), 4);
        // An older capture has neither.
        let old = write(
            "input_shaper",
            &serde_json::json!({}),
            &[("X".into(), samples(4, 0.))],
            true,
        );
        let mut capture = Capture::open(Box::new(Cursor::new(old))).unwrap();
        assert!(capture.moves("X").unwrap().is_empty() && capture.timebase("X").is_empty());
    }

    #[test]
    fn skips_records_it_doesnt_know() {
        let mut bytes = write_with(
            "input_shaper",
            &serde_json::json!({}),
            &[("X".into(), samples(4, 0.))],
            &[],
            false,
        );
        // A later record with a payload, and a moves record with other fields: skipped by their byte length.
        bytes.extend_from_slice(b"{\"m\": \"X\", \"later\": 2, \"bytes\": 16}\n");
        bytes.extend_from_slice(&[0xffu8; 16]);
        bytes.extend_from_slice(b"{\"m\": \"X\", \"moves\": 1, \"bytes\": 64, \"fields\": [\"a\"]}\n");
        bytes.extend_from_slice(&[0xffu8; 64]);
        bytes.extend_from_slice(b"{\"m\": \"X\", \"note\": \"json only\"}\n");
        write_moves(&mut bytes, "X", &[Move::from_row(&[10., 0.005, 0., 3000., 1., 0., 0.])]);
        bytes.extend_from_slice(b"{\"end\": true}\n");
        let mut capture = Capture::open(Box::new(Cursor::new(bytes))).unwrap();
        assert_eq!(capture.load("X").unwrap().len(), 4);
        assert_eq!(capture.moves("X").unwrap().len(), 1);
    }
}
