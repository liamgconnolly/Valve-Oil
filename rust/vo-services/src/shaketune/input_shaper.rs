//! Shake&Tune's input shaper calibration (`shaper_computation.py`), with WobbleScope's corrections
//! (mjonuschat/wobblescope, GPL-3.0-or-later, `crates/core/src/fit.rs`, `resonance.rs` and `psd.rs`, ported here):
//! - The analysis reads up to 1.5 times the test's end frequency (never below `max_freq`), and the shaper search
//!   tries frequencies up to the end of the test when that is above 150 Hz. The result warns when the best shaper's
//!   frequency is the highest the search tried.
//! - A shaper whose formulas don't hold at the estimated damping ratio is listed with a warning, not fitted.
//! - The damping ratio's width stops where the spectrum turns up again towards a second peak, and comes from a PSD
//!   with twice the usual window when the sweep moves slowly enough that the longer window doesn't blur the peak.
//! - A recording with no signal is reported as flat.

use serde_json::{json, Value};

use super::capture::{Capture, Samples};
use super::common::{detect_peaks, shaper_resonance};
use super::dsp::{bit_length, calc_freq_response, max, psd, spectrogram, CalibrationData};
use super::frf::{chirp_h1, commanded_accel, fit_delay, Move, Warning, DELAY_LOW, DELAY_TOP};
use super::shaper::{find_best_shaper, max_damping, top_test_freq, AUTOTUNE_SHAPERS, MAX_SHAPER_FREQ};
use super::{param_f64, param_opt_f64, Output};

const PEAKS_DETECTION_THRESHOLD: f64 = 0.05;
const PEAKS_EFFECT_THRESHOLD: f64 = 0.12;
const MAX_VIBRATIONS: f64 = 5.0;
/// How far above the test's end frequency the analysis reads, as a factor.
const SWEEP_CUTOFF_FACTOR: f64 = 1.5;
/// The most the sweep may move, in Hz, inside one window of the damping ratio's PSD.
const MAX_SWEEP_SMEAR_HZ: f64 = 1.3;

/// The frequencies the analysis reads up to and the shaper search tries below: (analysis, search).
fn frequency_limits(params: &Value, psd_reach: f64) -> (f64, f64) {
    let max_freq = param_f64(params, "max_freq", 200.);
    let tested = params
        .get("test_params")
        .and_then(|t| param_opt_f64(t, "max_freq"))
        .filter(|f| f.is_finite() && *f > 0.);
    match tested {
        Some(end) => (
            max_freq.max(end * SWEEP_CUTOFF_FACTOR),
            end.min(psd_reach).max(MAX_SHAPER_FREQ),
        ),
        None => (max_freq, MAX_SHAPER_FREQ),
    }
}

/// The normalized PSD the damping ratio is read from: with twice the usual window when the sweep moves at most
/// 1.3 Hz inside it, otherwise None.
fn damping_spectrum(samples: &Samples, hz_per_sec: Option<f64>) -> Option<CalibrationData> {
    let rate = hz_per_sec.filter(|r| r.is_finite() && *r > 0.)?;
    let n = samples.len();
    let fs = n as f64 / (samples.t[n - 1] - samples.t[0]);
    let window = (1usize << bit_length(fs * 0.5 - 1.)) * 2;
    if window as f64 / fs * rate > MAX_SWEEP_SMEAR_HZ || n <= window {
        return None;
    }
    let (freqs, px) = psd(&samples.x, fs, window);
    let (_, py) = psd(&samples.y, fs, window);
    let (_, pz) = psd(&samples.z, fs, window);
    let psd_sum = px.iter().zip(&py).zip(&pz).map(|((a, b), c)| a + b + c).collect();
    let mut data = CalibrationData {
        freq_bins: freqs,
        psd_sum,
        psd_x: px,
        psd_y: py,
        psd_z: pz,
    };
    data.normalize_to_frequencies();
    Some(data)
}

pub fn analyze(capture: &mut Capture) -> Result<Output, String> {
    let names = capture.names();
    let Some(first) = names.first() else {
        return Err("No valid data found in the provided measurements!".into());
    };
    let mut out = Output::default();
    if names.len() > 1 {
        out.say("Warning: incorrect number of measurements detected. Only the first one will be used!");
    }
    let params = capture.params.clone();
    let scv = param_f64(&params, "scv", 5.);
    let max_smoothing = param_opt_f64(&params, "max_smoothing");
    let samples = capture.load(first)?;
    let hz_per_sec = params.get("test_params").and_then(|t| param_opt_f64(t, "hz_per_sec"));

    // _calibrate_shaper
    let mut calibration = calc_freq_response(&samples)?;
    calibration.normalize_to_frequencies();
    let reach = calibration.freq_bins.last().copied().unwrap_or(0.);
    let (max_freq, search_end) = frequency_limits(&params, reach);
    let flat = !calibration
        .freq_bins
        .iter()
        .zip(&calibration.psd_sum)
        .any(|(f, p)| *f <= max_freq && *p > 0.);
    if flat {
        let (pdata, bins, t) = spectrogram(&samples)?;
        return Ok(flat_result(
            out,
            &params,
            &calibration.cut(max_freq),
            max_freq,
            (pdata, bins, t),
        ));
    }
    let mechanical = match damping_spectrum(&samples, hz_per_sec) {
        Some(long) => shaper_resonance(&long.psd_sum, &long.freq_bins),
        None => shaper_resonance(&calibration.psd_sum, &calibration.freq_bins),
    };
    let fr = mechanical.fr;
    let zeta = mechanical.zeta.unwrap_or(0.1);
    let (names, unfitted): (Vec<&str>, Vec<&str>) = AUTOTUNE_SHAPERS.iter().partition(|name| zeta < max_damping(name));
    let (choice, shapers) = find_best_shaper(
        &names,
        &calibration.freq_bins,
        &calibration.psd_sum,
        zeta,
        scv,
        max_smoothing,
        Some(max_freq),
        search_end,
    )
    .ok_or("No input shaper could be fitted to this measurement.")?;
    out.say(&format!(
        "Detected a square corner velocity of {scv:.1} and a damping ratio of {zeta:.3}. These values will be used to \
         compute the input shaper filter recommendations"
    ));
    for name in &unfitted {
        out.warn(&format!(
            "{} isn't fitted, because the damping ratio of {zeta:.3} is above the {} its formulas hold for",
            name.to_uppercase(),
            max_damping(name)
        ));
    }
    let top = top_test_freq(&choice.name, search_end);
    let at_search_limit = (choice.freq - top).abs() < 0.1;

    // A moves record that can't be read loses only the response.
    let moves = capture.moves(first).unwrap_or_default();
    let timebase = capture.timebase(first);
    let frf = frequency_response(&params, &moves, &timebase, &samples, fr, zeta, max_freq);
    let (pdata, bins, t) = spectrogram(&samples)?;
    drop(samples);

    let cd = calibration.cut(max_freq);
    let freqs = &cd.freq_bins;
    let psd_max = max(&cd.psd_sum);
    let peaks_threshold = [PEAKS_DETECTION_THRESHOLD * psd_max, PEAKS_EFFECT_THRESHOLD * psd_max];
    let (peaks, peaks_freqs) = detect_peaks(&cd.psd_sum, freqs, peaks_threshold[0], None, 5, 3);
    let above = peaks.iter().filter(|&&p| cd.psd_sum[p] > peaks_threshold[1]).count();
    let formatted: Vec<String> = peaks_freqs.iter().map(|f| format!("{f:.1}")).collect();
    out.say(&format!(
        "Peaks detected on the graph: {} @ {} Hz ({above} above effect threshold)",
        peaks.len(),
        formatted.join(", ")
    ));

    let mut table = Vec::new();
    let mut shapers_json = Vec::new();
    let mut perf: Option<(&str, f64, f64)> = None; // name, accel, freq
    let mut perf_accel = 0.;
    let mut max_smoothing_computed: f64 = 0.;
    let mut klipper_freq = 0.;
    let mut klipper_accel = 0.;
    for s in &shapers {
        let vals = s.vals_on(freqs);
        table.push(
            json!({"type": s.name.to_uppercase(), "frequency": s.freq, "vibrations": s.vibrs,
            "smoothing": s.smoothing, "max_accel": s.max_accel}),
        );
        shapers_json.push(json!({"name": s.name, "freq": s.freq, "vals": vals, "vibrs": s.vibrs,
            "smoothing": s.smoothing, "score": s.score, "max_accel": s.max_accel}));
        max_smoothing_computed = max_smoothing_computed.max(s.smoothing);
        if s.name == choice.name {
            klipper_freq = s.freq;
            klipper_accel = s.max_accel;
        }
        if perf_accel < s.max_accel && s.vibrs * 100. < MAX_VIBRATIONS {
            perf = Some((&s.name, s.max_accel, s.freq));
            perf_accel = s.max_accel;
        }
    }

    out.say("Recommended filters:");
    let mut recommendations = Vec::new();
    let shaper_choices: Vec<String>;
    let mut recommended = Vec::new();
    match perf {
        Some((name, accel, freq)) if name != choice.name && accel >= klipper_accel => {
            let perf_line = format!("    -> For performance: {} @ {freq:.1} Hz", name.to_uppercase());
            let low_line = format!(
                "    -> For low vibrations: {} @ {klipper_freq:.1} Hz",
                choice.name.to_uppercase()
            );
            out.say(&format!("{perf_line} (with a damping ratio of {zeta:.3})"));
            out.say(&format!("{low_line} (with a damping ratio of {zeta:.3})"));
            recommendations.push(perf_line);
            recommendations.push(low_line);
            shaper_choices = vec![choice.name.to_uppercase(), name.to_uppercase()];
            recommended.push(json!({"role": "performance", "type": name, "freq": freq}));
            recommended.push(json!({"role": "low_vibrations", "type": choice.name, "freq": klipper_freq}));
        }
        _ => {
            let line = format!(
                "    -> Best shaper: {} @ {klipper_freq:.1} Hz",
                choice.name.to_uppercase()
            );
            out.say(&format!("{line} (with a damping ratio of {zeta:.3})"));
            recommendations.push(line);
            shaper_choices = vec![choice.name.to_uppercase()];
            recommended.push(json!({"role": "best", "type": choice.name, "freq": klipper_freq}));
        }
    }
    if at_search_limit {
        out.warn(&format!(
            "The best shaper is at {:.1} Hz, the highest frequency the search tried. The resonance may be higher, so \
             test up to a higher frequency.",
            choice.freq
        ));
    }

    let keep = t.iter().take_while(|&&f| f <= max_freq).count();
    let pdata: Vec<Vec<f64>> = pdata.into_iter().take(keep).collect();
    out.data = json!({
        "axis": params.get("axis").cloned().unwrap_or(Value::Null),
        "calibration_data": {"freq_bins": cd.freq_bins, "psd_sum": cd.psd_sum, "psd_x": cd.psd_x,
            "psd_y": cd.psd_y, "psd_z": cd.psd_z},
        "shapers": shapers_json,
        "shaper_table_data": {"shapers": table, "recommendations": recommendations, "damping_ratio": zeta},
        "shaper_choices": shaper_choices,
        "recommended": recommended,
        "peaks": peaks,
        "peaks_freqs": peaks_freqs,
        "peaks_threshold": peaks_threshold,
        "fr": fr,
        "zeta": zeta,
        "t": &t[..keep],
        "bins": bins,
        "pdata": pdata,
        "test_params": params.get("test_params").cloned().unwrap_or(Value::Null),
        "max_smoothing": max_smoothing,
        "scv": scv,
        "max_freq": max_freq,
        "max_scale": params.get("max_scale").cloned().unwrap_or(Value::Null),
        "compat": false,
        "max_smoothing_computed": max_smoothing_computed,
        "shaper_search_max_freq": search_end,
        "best_at_search_limit": at_search_limit,
        "unfitted_shapers": unfitted.iter().map(|n| json!({"name": n, "max_damping": max_damping(n)}))
            .collect::<Vec<_>>(),
        "flat": false,
    });
    if let Some(frf) = frf {
        out.data["frf"] = frf;
    }
    Ok(out)
}

/// Cycles per point of the response.
const FRF_CYCLES: usize = 8;
/// The response is reported from this frequency up to max_freq.
const FRF_LOW: f64 = 10.;
/// Harmonic distortion above this, dB, below the resonance is warned about.
const DISTORTION_WARN_DB: f64 = 1.;

/// The toolhead's response to the commanded acceleration along the test's axis, with the delay and the axis sign
/// taken out (`frf.rs`). None without the capture's moves.
fn frequency_response(
    params: &Value,
    moves: &[Move],
    timebase: &[[f64; 3]],
    samples: &Samples,
    fr: Option<f64>,
    zeta: f64,
    max_freq: f64,
) -> Option<Value> {
    let (dir, measured) = match params.get("axis").and_then(Value::as_str) {
        Some("x") => ([1., 0., 0.], &samples.x),
        Some("y") => ([0., 1., 0.], &samples.y),
        _ => return None,
    };
    if moves.is_empty() {
        return None;
    }
    let x = commanded_accel(moves, dir, &samples.t);
    let points: Vec<_> = chirp_h1(moves, dir, &samples.t, &x, measured, FRF_CYCLES)
        .into_iter()
        .filter(|p| p.f >= FRF_LOW && p.f <= max_freq)
        .collect();
    if points.is_empty() {
        return None;
    }
    let fit = fr.and_then(|fr| fit_delay(&points, fr, zeta, (!timebase.is_empty()).then_some(timebase)));
    // Each warning a code and its numbers, worded by the UI.
    let mut warnings: Vec<Value> = fit
        .iter()
        .flat_map(|f| &f.warnings)
        .map(|w| match w {
            Warning::PhaseOffset(deg) => json!({"code": "phase_offset", "deg": deg}),
            Warning::DelayOutOfRange(ms) => json!({"code": "delay_out_of_range", "ms": ms}),
        })
        .collect();
    if fit.is_none() {
        warnings.push(match fr {
            Some(fr) if DELAY_TOP * fr < DELAY_LOW + 3. => json!({"code": "delay_band_narrow", "fr": fr}),
            _ => json!({"code": "no_delay_fit"}),
        });
    }
    let worst = points
        .iter()
        .filter(|p| p.f < fr.unwrap_or(f64::INFINITY))
        .filter_map(|p| p.distortion_db)
        .fold(0f64, |m, d| m.max(d.abs()));
    if worst > DISTORTION_WARN_DB {
        warnings.push(json!({"code": "distortion", "db": worst}));
    }
    // The response assumes evenly spaced samples; a gap in them shifts the phase near it.
    let n = samples.t.len();
    let mean = (samples.t[n - 1] - samples.t[0]) / (n - 1) as f64;
    let widest = samples.t.windows(2).map(|w| w[1] - w[0]).fold(0f64, f64::max);
    if widest > 1.5 * mean {
        warnings.push(json!({"code": "sample_gap", "ms": widest * 1e3}));
    }
    let mut phase: Vec<f64> = Vec::with_capacity(points.len());
    let mut mag = Vec::with_capacity(points.len());
    for p in &points {
        let h = fit.as_ref().map_or(p.h, |f| f.correct(p));
        let mut deg = h.arg().to_degrees();
        if let Some(last) = phase.last() {
            deg -= 360. * ((deg - last) / 360.).round();
        }
        phase.push(deg);
        mag.push(20. * h.abs().log10());
    }
    Some(json!({
        "freqs": points.iter().map(|p| p.f).collect::<Vec<_>>(),
        "mag_db": mag,
        "phase_deg": phase,
        // The upper side of the magnitude's standard error.
        "se_db": points
            .iter()
            .map(|p| (p.h.abs() > 0.).then(|| 20. * (1. + p.se_mag / p.h.abs()).log10()))
            .collect::<Vec<_>>(),
        "se_deg": points.iter().map(|p| p.se_deg).collect::<Vec<_>>(),
        "coherence": points.iter().map(|p| p.coh).collect::<Vec<_>>(),
        "m": points.iter().map(|p| p.m).collect::<Vec<_>>(),
        "distortion_db": points.iter().map(|p| p.distortion_db).collect::<Vec<_>>(),
        "delay_s": fit.as_ref().map(|f| f.tau),
        "delay_steps": fit.as_ref().map_or(vec![], |f| f.steps.iter().map(|(t, d)| [*t, *d]).collect()),
        "flipped": fit.as_ref().is_some_and(|f| f.flipped),
        "warnings": warnings,
    }))
}

/// The result of a recording with no signal: its spectra and spectrogram, and no shapers.
fn flat_result(
    mut out: Output,
    params: &Value,
    cd: &CalibrationData,
    max_freq: f64,
    (pdata, bins, t): (Vec<Vec<f64>>, Vec<f64>, Vec<f64>),
) -> Output {
    out.warn("The recording is flat. The accelerometer measured no vibration, so no shaper can be fitted.");
    let keep = t.iter().take_while(|&&f| f <= max_freq).count();
    let pdata: Vec<Vec<f64>> = pdata.into_iter().take(keep).collect();
    out.data = json!({
        "axis": params.get("axis").cloned().unwrap_or(Value::Null),
        "calibration_data": {"freq_bins": cd.freq_bins, "psd_sum": cd.psd_sum, "psd_x": cd.psd_x,
            "psd_y": cd.psd_y, "psd_z": cd.psd_z},
        "shapers": [],
        "shaper_table_data": {"shapers": [], "recommendations": [], "damping_ratio": null},
        "shaper_choices": [],
        "recommended": [],
        "peaks": [],
        "peaks_freqs": [],
        "peaks_threshold": [0.0, 0.0],
        "fr": null,
        "zeta": null,
        "t": &t[..keep],
        "bins": bins,
        "pdata": pdata,
        "test_params": params.get("test_params").cloned().unwrap_or(Value::Null),
        "max_smoothing": param_opt_f64(params, "max_smoothing"),
        "scv": param_f64(params, "scv", 5.),
        "max_freq": max_freq,
        "max_scale": params.get("max_scale").cloned().unwrap_or(Value::Null),
        "compat": false,
        "max_smoothing_computed": 0.0,
        "shaper_search_max_freq": null,
        "best_at_search_limit": false,
        "unfitted_shapers": [],
        "flat": true,
    });
    out
}

#[cfg(test)]
mod tests {
    use super::super::capture;
    use super::super::reference::{measurement, synthetic};
    use super::*;

    /// A sweep from `f_start` to `f_end` at `hz_per_sec` through `modes` of (frequency, damping ratio, gain), with
    /// `tested` as the test's end frequency (null for none).
    fn sweep(f_start: f64, f_end: f64, hz_per_sec: f64, modes: Value, tested: impl Into<Value>) -> Output {
        let seconds = (f_end - f_start) / hz_per_sec;
        let spec = measurement(
            "X",
            1600.,
            seconds,
            5,
            json!({"sweep": {"f_start": f_start, "f_end": f_end, "accel_per_hz": 60.0, "modes": modes}}),
        );
        let params = json!({"axis": "x", "scv": 5.0, "max_smoothing": null, "max_freq": 200.0,
            "test_params": {"min_freq": f_start, "max_freq": tested.into(), "hz_per_sec": hz_per_sec}});
        analyze(&mut synthetic("input_shaper", params, &[spec], &[])).unwrap()
    }

    #[test]
    fn a_resonance_above_150_hz_is_searched_for() {
        let out = sweep(100., 220., 10., json!([[170.0, 0.05, 6.0]]), 220.);
        assert_eq!(out.data["shaper_search_max_freq"], json!(220.0));
        assert_eq!(out.data["max_freq"], json!(330.0));
        let best = out.data["recommended"].as_array().unwrap().last().unwrap()["freq"]
            .as_f64()
            .unwrap();
        assert!(best > 150., "{best}");
        let fr = out.data["fr"].as_f64().unwrap();
        assert!((fr - 170.).abs() < 3., "{fr}");
        assert_eq!(out.data["best_at_search_limit"], json!(false));
    }

    #[test]
    fn a_best_shaper_at_the_top_of_the_search_is_warned_about() {
        // A capture that doesn't record the test's end searches up to 150 Hz, below the resonance at 180 Hz
        let out = sweep(60., 200., 10., json!([[180.0, 0.05, 6.0]]), Value::Null);
        assert_eq!(out.data["shaper_search_max_freq"], json!(150.0));
        assert_eq!(
            out.data["best_at_search_limit"],
            json!(true),
            "{}",
            out.data["recommended"]
        );
        let warned = out
            .warnings
            .iter()
            .any(|w| w.contains("the highest frequency the search tried"));
        assert!(warned, "{:?}", out.warnings);
    }

    fn unfitted(out: &Output) -> Vec<String> {
        let names = out.data["unfitted_shapers"].as_array().unwrap();
        names.iter().map(|u| u["name"].as_str().unwrap().to_string()).collect()
    }

    #[test]
    fn shapers_that_cant_take_a_heavy_damping_are_listed_not_fitted() {
        // A mode with a damping ratio of 0.35 reads about 0.27 here, too much for 3hump_ei
        let out = sweep(10., 110., 9., json!([[50.0, 0.35, 6.0]]), 110.);
        let zeta = out.data["zeta"].as_f64().unwrap();
        assert!((0.2..0.3).contains(&zeta), "{zeta}");
        assert_eq!(unfitted(&out), ["3hump_ei"]);
        let fitted = out.data["shapers"].as_array().unwrap();
        let fitted: Vec<&str> = fitted.iter().map(|s| s["name"].as_str().unwrap()).collect();
        assert_eq!(fitted, ["zv", "mzv", "ei", "2hump_ei"]);
        let warned = out.warnings.iter().any(|w| w.starts_with("3HUMP_EI isn't fitted"));
        assert!(warned, "{:?}", out.warnings);
        // Heavier still, 2hump_ei and ei drop out too
        let out = sweep(10., 110., 9., json!([[50.0, 0.7, 6.0]]), 110.);
        let zeta = out.data["zeta"].as_f64().unwrap();
        assert!(zeta >= 0.3, "{zeta}");
        assert!(
            unfitted(&out).contains(&"2hump_ei".to_string()),
            "{zeta} {:?}",
            unfitted(&out)
        );
    }

    #[test]
    fn close_peaks_and_a_slow_sweep_read_the_first_peak_alone() {
        // At 1 Hz/s the damping ratio comes from the longer window, and its width stops in the valley before 57 Hz
        let modes = json!([[48.0, 0.05, 6.0], [57.0, 0.05, 5.0]]);
        let slow = sweep(30., 70., 1., modes.clone(), 70.).data["zeta"].as_f64().unwrap();
        let wide = {
            let spec = measurement(
                "X",
                1600.,
                40.,
                5,
                json!({"sweep": {"f_start": 30.0, "f_end": 70.0,
                "accel_per_hz": 60.0, "modes": modes}}),
            );
            let calibration = calc_freq_response(&super::super::reference::synth(&spec)).unwrap();
            let mut calibration = calibration;
            calibration.normalize_to_frequencies();
            super::super::common::compute_mechanical_parameters(&calibration.psd_sum, &calibration.freq_bins, None)
                .zeta
                .unwrap()
        };
        assert!(
            slow < 0.09 && wide > 1.3 * slow,
            "{slow} against upstream's width {wide}"
        );
    }

    #[test]
    fn an_all_zero_recording_is_reported_as_flat() {
        let spec = measurement("X", 1600., 3., 5, json!({"noise": 0.0, "gravity": [0.0, 0.0, 0.0]}));
        let params = json!({"axis": "x", "scv": 5.0, "max_freq": 200.0,
            "test_params": {"min_freq": 5.0, "max_freq": 100.0, "hz_per_sec": 1.0}});
        let out = analyze(&mut synthetic("input_shaper", params, &[spec], &[])).unwrap();
        assert_eq!(out.data["flat"], json!(true));
        assert_eq!(out.data["shapers"], json!([]));
        assert_eq!(out.warnings.len(), 1);
        assert!(out.data["pdata"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|r| r.as_array().unwrap())
            .all(|v| v.as_f64() == Some(0.)));
    }

    /// The input shaper test from 10 to 60 Hz along X through a resonance at 50 Hz, zeta 0.1, with its moves when
    /// with_moves.
    fn chirp_capture(with_moves: bool) -> Capture {
        let (moves, t, x) = super::super::frf::tests::chirp(10., 60.);
        let y = super::super::frf::tests::filter(super::super::frf::tests::plant_filter(50., 0.1), &x);
        let samples = Samples {
            z: vec![9810.; t.len()],
            y: vec![0.; t.len()],
            x: y,
            t,
        };
        let params = json!({"axis": "x", "scv": 5.0, "max_smoothing": null, "max_freq": 200.0,
            "test_params": {"min_freq": 10.0, "max_freq": 60.0, "hz_per_sec": 1.0}});
        let mut bytes = capture::write_with("input_shaper", &params, &[("X".into(), samples)], &[], false);
        if with_moves {
            capture::write_moves(&mut bytes, "X", &moves);
        }
        bytes.extend_from_slice(b"{\"end\": true}\n");
        Capture::open(Box::new(std::io::Cursor::new(bytes))).unwrap()
    }

    #[test]
    fn the_response_comes_with_the_moves() {
        let out = analyze(&mut chirp_capture(true)).unwrap();
        let frf = &out.data["frf"];
        let freqs: Vec<f64> = serde_json::from_value(frf["freqs"].clone()).unwrap();
        let mag: Vec<f64> = serde_json::from_value(frf["mag_db"].clone()).unwrap();
        let phase: Vec<f64> = serde_json::from_value(frf["phase_deg"].clone()).unwrap();
        assert!(freqs.len() > 100 && freqs[0] >= 10. && *freqs.last().unwrap() <= 200.);
        for key in ["se_db", "se_deg", "coherence", "m", "distortion_db"] {
            assert_eq!(frf[key].as_array().unwrap().len(), freqs.len(), "{key}");
        }
        // Below the resonance the response is the plant's, with no delay.
        for f in [15., 25., 40.] {
            let i = freqs.iter().position(|g| *g >= f).unwrap();
            let want = super::super::frf::plant(50., 0.1, freqs[i]);
            let (db, deg) = (20. * want.abs().log10(), want.arg().to_degrees());
            assert!(
                (mag[i] - db).abs() < 0.5 && (phase[i] - deg).abs() < 3.,
                "{f}: {} {} {db} {deg}",
                mag[i],
                phase[i]
            );
        }
        assert!(frf["delay_s"].as_f64().unwrap().abs() < 0.2e-3, "{}", frf["delay_s"]);
        assert_eq!(frf["flipped"], false);
        assert!(frf["delay_steps"].as_array().unwrap().is_empty());
        // Without them, no response.
        let out = analyze(&mut chirp_capture(false)).unwrap();
        assert!(out.data.get("frf").is_none());
    }

    #[test]
    fn a_low_resonance_is_warned_about_by_code() {
        let mut capture = chirp_capture(true);
        let samples = capture.load("X").unwrap();
        let moves = capture.moves("X").unwrap();
        let params = json!({"axis": "x"});
        let frf = frequency_response(&params, &moves, &[], &samples, Some(18.), 0.1, 200.).unwrap();
        assert_eq!(frf["delay_s"], Value::Null);
        assert_eq!(frf["warnings"], json!([{"code": "delay_band_narrow", "fr": 18.0}]));
        let frf = frequency_response(&params, &moves, &[], &samples, Some(50.), 0.1, 200.).unwrap();
        assert_eq!(frf["warnings"], json!([]));
    }
}
