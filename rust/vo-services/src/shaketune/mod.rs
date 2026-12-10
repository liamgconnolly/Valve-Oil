//! `vo-services shaketune analyze <capture.vost> <result.json>`: Shake&Tune's analysis for Valve Oil's Klipper
//! module (`installer/klipper/extras/shaketune.py`), which records a tool's measurements to a capture file and runs
//! this as a separate low-priority process.
//!
//! A port of Shake&Tune (Frix-x/klippain-shaketune, GPL-3.0, Copyright (C) 2024 Félix Boisselier) and of Klipper's
//! `shaper_calibrate.py` and `shaper_defs.py` (GPL-3.0, Copyright (C) 2020-2024 Dmitry Butyugin), with the fixes
//! listed in `README.md`, many of them ported from WobbleScope (mjonuschat/wobblescope, GPL-3.0-or-later, by Morton
//! Jonuschat). The result file's fields are listed there too.

mod axes_map;
mod belts;
pub(crate) mod capture;
mod common;
pub(crate) mod dsp;
// analyze doesn't read the capture's moves record yet.
#[allow(dead_code)]
mod frf;
mod input_shaper;
mod result;
mod shaper;
mod static_freq;
mod vibrations;

#[cfg(test)]
mod reference;

use std::fs::File;
use std::path::Path;

use serde_json::Value;
use vo_common::paths;

use capture::Capture;

const USAGE: &str = "usage: vo-services shaketune analyze <capture.vost> <result.json>";

/// What an analysis found: console lines, the warnings among them, and the result's `data` at full precision.
#[derive(Debug, Default)]
pub struct Output {
    pub summary: Vec<String>,
    pub warnings: Vec<String>,
    pub data: Value,
}

impl Output {
    fn say(&mut self, line: &str) {
        self.summary.push(line.to_string());
    }

    fn warn(&mut self, line: &str) {
        self.summary.push(line.to_string());
        self.warnings.push(line.to_string());
    }
}

fn param_f64(params: &Value, name: &str, default: f64) -> f64 {
    params.get(name).and_then(Value::as_f64).unwrap_or(default)
}

fn param_opt_f64(params: &Value, name: &str) -> Option<f64> {
    params.get(name).and_then(Value::as_f64)
}

/// Runs the capture's tool.
fn run(capture: &mut Capture) -> Result<Output, String> {
    match capture.tool.as_str() {
        "input_shaper" => input_shaper::analyze(capture),
        "belts" => belts::analyze(capture),
        "static_freq" => static_freq::analyze(capture),
        "vibrations" => vibrations::analyze(capture),
        "axes_map" => axes_map::analyze(capture),
        other => Err(format!("The capture's tool {other} isn't one Shake&Tune has.")),
    }
}

/// Lowers this process's CPU and I/O priority, so Klipper's host isn't kept waiting.
pub(crate) fn lower_priority() {
    // SAFETY: plain system calls on this process, whose failure leaves the priority as it was.
    unsafe {
        libc::setpriority(libc::PRIO_PROCESS, 0, 19);
        #[cfg(target_os = "linux")]
        {
            const IOPRIO_WHO_PROCESS: libc::c_long = 1;
            const IOPRIO_CLASS_IDLE: libc::c_long = 3;
            libc::syscall(
                libc::SYS_ioprio_set,
                IOPRIO_WHO_PROCESS,
                0 as libc::c_long,
                IOPRIO_CLASS_IDLE << 13,
            );
        }
    }
}

fn analyze(input: &Path, output: &Path) -> Result<(), String> {
    let file = File::open(input).map_err(|e| format!("Can't read the capture {}: {e}", input.display()))?;
    let mut capture = Capture::open(Box::new(file))?;
    let found = run(&mut capture)?;
    let name = output.file_stem().and_then(|s| s.to_str()).unwrap_or("").to_string();
    let result = result::document(&capture, &name, found);
    result::write(output, &result)
}

pub fn main(args: &[String]) -> u8 {
    match args {
        [command, input, output] if command == "analyze" => {
            lower_priority();
            match analyze(&paths::host(input), &paths::host(output)) {
                Ok(()) => 0,
                Err(message) => {
                    eprintln!("{}", message.replace('\n', " "));
                    1
                }
            }
        }
        _ => {
            eprintln!("{USAGE}");
            2
        }
    }
}
