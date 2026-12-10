# Shake&Tune analysis

`vo-services shaketune analyze <capture.vost> <result.json>` analyzes what Valve Oil's Klipper module
(`installer/klipper/extras/shaketune.py`) recorded for one of Shake&Tune's tools. It writes the result for Valve Oil UI
and for the module, which prints `summary` to Klipper's console. The design is in
`openspec/changes/archive/2026-12-06-add-shaketune/design.md`. In short:
- It runs at nice 19 in the idle I/O class, on one thread, and holds one measurement's samples at a time (both belts
  for a belt comparison).
- It writes the result through `.<name>.tmp` and a rename.
- It exits 0 on success, 1 with the reason as the last line of standard error, or 2 on a wrong command line.
- It refuses a capture without its `{"end": true}` record.

The analysis ports Shake&Tune (Frix-x/klippain-shaketune, main 354ee4b), and Klipper v0.14's `shaper_calibrate.py`
and `shaper_defs.py` from this repository's `klipper/`. It also ports WobbleScope's corrections to Shake&Tune
(mjonuschat/wobblescope v0.4.5, GPL-3.0-or-later, `docs/differences-from-shaketune.md` and `crates/core/src/`), listed
under "Where it differs from upstream".

| Module | Ports |
|---|---|
| `capture.rs` | the capture file (`.vost`, version 1), with its cruise and rest windows, moves and clock translations |
| `frf.rs` | the toolhead's response to the commanded acceleration, from the input shaper test's moves |
| `dsp.rs` | numpy's helpers, Klipper's `_psd` / `calc_freq_response` / `normalize_to_frequencies`, Shake&Tune's `compute_spectrogram` |
| `shaper.rs` | `shaper_defs.py` (with `mathutil.pseudo_inverse` for MZV), `fit_shaper`, `find_best_shaper` |
| `common.rs` | `common_func.py`: `compute_mechanical_parameters`, `detect_peaks`, and WobbleScope's peak and resonance helpers |
| `input_shaper.rs`, `belts.rs`, `static_freq.rs`, `vibrations.rs`, `axes_map.rs` | the five computations |
| `result.rs` | the result file |

## Checking against upstream

`scripts/shaketune_reference.py` runs upstream's own Python on synthetic recordings, with the fixes below applied, and
writes `testdata/<case>.json`. Each file holds the recording's spec, upstream's console lines, and its results. Each fix
is applied by replacing the upstream function concerned, so the files hold what the port must compute.
`input_shaper_slow` sweeps at 1 Hz/s through two close resonances, for the damping ratio's longer window and valley.
`reference.rs` makes the same samples from the spec and requires two things:
- the same console lines
- the same results within 1e-6 of the largest value in each array

Spectrograms and time series are compared by shape, sum, maximum and sampled cells. The largest deviation seen is
1.3e-12. To regenerate after a deliberate change:

```
uv run --with 'numpy<2' --with matplotlib --with zstandard python3 scripts/shaketune_reference.py <upstream checkout>
```

`--check` compares with the committed files instead.

The reference recordings have no cruise or rest windows, so the Rust tests check those against synthetic cases with
expected values worked out from the case. They also cover the belt imbalance, peaks at the band's edges, a resonance
above 150 Hz, a damping ratio too high for some shapers, an all-zero recording, each axes map case (QIDI's
`y, z, -x` mount among them), and each vibrations correction.

## Where it differs from upstream

| Change | Upstream | Here |
|---|---|---|
| Damping ratio (issue 147) | half-power points at max/√2 of the power spectrum, which reads ζ about 36% low | at max/2. A single mode with a known ζ reads within 2%. |
| Belt offset table (PR 283) | Belt A's peaks for both belts | `offsets` from each belt's own peak |
| MHI 0 | "Unknown mechanical health" | the lowest range includes 0 |
| Vibrations map (PR 279) | per-cell interpolation | one pass per motor, the same values |
| Peak refinement | a peak within `vicinity` of the start looks before index 0 and wraps around | it searches from the start, and a bin two smoothed peaks refine to is listed once |
| Vibration measurement names | the whole-number part of the angle and speed | the decimal too (`sp12_50` is 12.5 mm/s) |
| Motors' differences | in Python's set order | keys sorted |

WobbleScope's corrections, each ported from the WobbleScope file named in the module's header:

| Tool | Upstream | Here |
|---|---|---|
| belts | similarity and peaks over 0 to `max_freq` | over the swept band, the test's `min_freq` to `max_freq` (5 Hz up without one). The offsets and unpaired-peak penalty are shares of the band's highest value. The curves still cover 0 to `max_freq`. |
| belts | peaks on the 500-point grid with a 20-point window, so `max_freq` changes them | on each belt's own PSD bins, smoothed over 5 bins of the coarser PSD, refined within 4. A peak must stand more than 10% of its height above the higher of its two surrounding lows, so a ripple on a flat stretch isn't one. |
| belts | a peak in the first bins is misplaced, the last stretch isn't searched, a peak can be listed twice | the average is centred on every bin and padded with the end values, and each peak is listed once |
| belts | pairs up to 11 Hz apart (`distance < cutoff + 1`), numbered as matched | at most 10 Hz apart, numbered by rising frequency |
| belts | a flat curve gives NaN similarity, and the port printed n/a | 0% similarity and "Mechanical issue detected" |
| belts | the similarity is a correlation, so a belt twice as strong still scores 99% | the band is cut into 10 Hz windows, and three in a row where the same belt is stronger, each above 5% of the median window, form a run. The run with the lowest median weaker-to-stronger ratio is the imbalance. Below 0.8 (one belt over 1.25 times the other) it scales the similarity by `ratio / 0.8` before the MHI, and a warning names the belt, the ratio and the range. |
| input shaper | the analysis stops at `max_freq` (200 Hz) and the shaper search at 150 Hz | the analysis reads up to 1.5 times the test's end frequency (never below `max_freq`), and the search tries frequencies below the test's end when that is above 150 Hz, up to the PSD's last bin. A warning says when Klipper's choice is the highest frequency tried. |
| input shaper | a damping ratio above a shaper's limit fits it anyway | a shaper isn't fitted when the estimated ratio reaches Klipper's `max_damping_ratio` for it (0.2 for 3hump_ei, 0.3 for 2hump_ei, 0.4 for ei), and a warning lists it. The port never takes a damping ratio from the operator, so no shaper fails. |
| input shaper | the damping ratio's width runs over a second peak | it stops at a valley from which the spectrum climbs at least 10% of the peak before falling to half. Valleys are judged on a 3-bin moving average, which WobbleScope doesn't use, as a sweep's PSD ripples by more than 10% from bin to bin. With the test's `hz_per_sec`, when the sweep moves at most 1.3 Hz inside twice the usual window, the ratio comes from a PSD with that window. |
| input shaper | an all-zero recording fails | reported as flat, with no shapers |
| axes map | two moves on one accelerometer axis, or several of noise, stop with an error, and moves of noise give a map | "unable to determine correctly!", and "no motion seen" when X and Y stay under a quarter of `min(speed, √(accel × segment_length))` (`speed` from the capture, 80 mm/s without it). Neither suggests a map, and neither is an error. |
| axes map | a weak Z move that wiggles X's axis takes it | a move with under a quarter of the velocity of another on the same accelerometer axis is noise |
| axes map | Z from the Z move, or from X × Y when that is noise | Z from gravity when one accelerometer axis carries 90% of it, the X and Y moves are confident and perpendicular to it, and the Z move is noise, not confident, or agrees. Z is signed so it reads +g, and shown as computed. WobbleScope also asks that gravity reads positive and that X × Y points up, which fails on QIDI's `y, z, -x` mount, whose X × Y points down. |
| axes map | one baseline for a whole move | with the capture's rest windows, the rest before the move up to its middle and the rest after it from there, and only the move and 0.15 s either side integrated |
| axes map | a mirrored reading is silently made a rotation | the result warns. The confidence is averaged over measured axes, and the noise verdict's limits are 30% and 60% of the acceleration, as its warning is. |
| vibrations | each step's whole recording | with the capture's cruise windows, the Welch windows of the constant-speed stretches only. A step whose shortest stretch is under the usual window uses the largest power of two that fits if that is at least half of it, and one shorter still is left out. A capture without them reads as upstream. |
| vibrations | angles from 0 to 360 inclusive, so 0° is there twice | 720 angles from 0 to 359.5°, and a good angle range across 0° is one range |
| vibrations | energy extrapolated below the lowest speed can go negative | raised to 0 |
| vibrations | the speed curves smoothed over 15 points and the speeds to avoid found over 10, so the speed increment changes them | over 4.96 and 3.31 mm/s, upstream's widths on a default run |
| vibrations | a range ends one point past its last (at its last point at the end of the curve), and a single point counts | it ends at its last point, and needs two |
| vibrations | no good speed range stops with an error | it is reported |
| vibrations | the motor profile smoothed over 20 bins (31 Hz) with zero padding, each angle weighted by the energy at half its angle | smoothed over 8 Hz with the end values repeated, weighted at the motor's own angle |
| vibrations | the motor resonance is the strongest bin above 30 Hz | the strongest peak that falls to half its height on both sides inside the range, with a warning when the strongest bin reaches the top |
| vibrations | symmetry of opposite sides is NaN | 0%. A flat map stays null, printed n/a. |

## Result file

```json
{"format": "vo-shaketune-result", "version": 1, "tool": "input_shaper", "name": "<result file stem>",
 "created": "<the capture's>", "params": {<the capture's>}, "summary": ["console lines"],
 "warnings": ["the warning lines among summary"], "data": {...}}
```

Floats have 5 significant digits. Non-numbers are null. Indices are integers into the arrays named beside them.

### `input_shaper`

| Field | Meaning |
|---|---|
| `axis` | `x` or `y`, from the capture |
| `calibration_data` | `freq_bins` (Hz, up to `max_freq`) and `psd_sum`, `psd_x`, `psd_y`, `psd_z` on them, normalized to frequency as Klipper does |
| `shapers` | each shaper type's fit, in Klipper's order (zv, mzv, ei, 2hump_ei, 3hump_ei): `name`, `freq` (Hz), `vals` (its response on `calibration_data.freq_bins`, 0–1), `vibrs` (remaining vibrations, 0–1), `smoothing`, `score`, `max_accel` (mm/s²) |
| `shaper_table_data` | `shapers` (`type` in capitals, `frequency`, `vibrations` 0–1, `smoothing`, `max_accel`, the same order as `shapers`), `recommendations` (upstream's lines), `damping_ratio` |
| `shaper_choices` | Klipper's choice first, then the performance one if there is one, in capitals |
| `recommended` | `[{"role": "performance" \| "low_vibrations" \| "best", "type": "mzv", "freq": 45.6}]`: what `VO_SHAKETUNE_APPLY` takes |
| `peaks`, `peaks_freqs` | detected peaks as indices into `calibration_data.freq_bins`, and their frequencies |
| `peaks_threshold` | [detection, effect] power levels |
| `fr`, `zeta` | resonant frequency and damping ratio. `zeta` is 0.1 when it can't be estimated. |
| `t`, `bins`, `pdata` | the spectrogram, under upstream's names. `t` holds **frequencies** (Hz, up to `max_freq`), `bins` holds **times** (s), and `pdata[i][j]` is the power at `t[i]` and `bins[j]`. It is max-pooled to at most 300 × 300, with `t` and `bins` the mean of each pooled range. |
| `test_params`, `max_smoothing`, `scv`, `max_freq`, `max_scale` | the test's settings, from the capture |
| `compat` | always false |
| `max_smoothing_computed` | the largest smoothing among `shapers` |
| `shaper_search_max_freq` | the frequency the shaper search tried below (Hz), or null for a flat recording |
| `best_at_search_limit` | whether Klipper's choice is the highest frequency the search tried |
| `frf` | with the capture's moves only: per point `freqs`, `mag_db`, `phase_deg` (delay and axis sign taken out), `se_db`, `se_deg`, `coherence`, `m`, `distortion_db`; `delay_s`, `delay_steps` ([print time, change in s]), `flipped`, and `warnings` as `{code, …numbers}` (`phase_offset`, `delay_out_of_range`, `delay_band_narrow`, `no_delay_fit`, `distortion`, `sample_gap`) |
| `unfitted_shapers` | `[{"name": "3hump_ei", "max_damping": 0.2}]`: shapers left out because the damping ratio is too high for them |
| `flat` | true for a recording with no signal, whose `shapers`, `recommended` and `peaks` are empty and `fr` and `zeta` null |

`max_freq` is the frequency the analysis read up to. `pdata` can hold zeros.

### `belts`

| Field | Meaning |
|---|---|
| `signal1`, `signal2` | each belt: `freqs` (500 points from 0 to `max_freq`), `psd`, `peaks` (indices of the grid points nearest each peak), `paired_peaks` (shared, by rising frequency: `[[[index, freq, psd] of belt 1, [index, freq, psd] of belt 2], ...]`, `freq` where the peak was found on the belt's own bins), `unpaired_peaks` (this belt's indices) |
| `signal1_belt`, `signal2_belt` | labels such as `A (axis 1,-1)` |
| `similarity_factor` | 0–100 over the swept band, or null for kinematics other than CoreXY/CoreXZ |
| `mhi` | mechanical health text, or null as `similarity_factor` |
| `offsets` | per paired peak, by rising frequency: `label` (α, β, …), `frequency_offset` (Hz), `amplitude_offset` (% of the band's highest power) |
| `imbalance` | `state` (`found`, `none_found`, or `unavailable` for a band under 30 Hz or too little power), and when found `stronger` (the belt, such as `B`), `ratio` (its median power over the other's, at least 1), `from_hz` and `to_hz`, else null. `lowers_health` is true when the ratio is above 1.25 and lowered `mhi`. |
| `band` | `[from, to]` Hz, the swept band the figures read |
| `kinematics`, `test_params`, `max_freq`, `max_scale` | from the capture |

Paired peak `n` is labeled `label + "1"` on belt 1 and `label + "2"` on belt 2, and unpaired peaks are numbered 1, 2, …
across both belts, as upstream's graph labels them.

### `static_freq`

`freq`, `duration`, `accel_per_hz` from the capture, `max_freq`, and the spectrogram as `t` (frequencies), `bins`
(times) and `pdata`, as for `input_shaper`.

### `vibrations`

| Field | Meaning |
|---|---|
| `all_speeds` | the map's speeds (mm/s): 6 per measured speed, from the lowest to the highest |
| `all_angles` | the map's angles: 720 from 0 to 359.5° |
| `all_angles_energy` | energy per angle (on `all_angles`), smoothed |
| `spectrogram_data` | the speed × angle energy map, `[angle][speed]`, max-pooled to at most 300 × 300. Its axes are `spectrogram_angles` and `spectrogram_speeds`, each the mean of a pooled range. `all_angles` and `all_speeds` stay whole because the indices below refer to them. |
| `sp_min_energy`, `sp_max_energy`, `sp_variance_energy`, `vibration_metric` | per speed (on `all_speeds`), smoothed |
| `num_peaks`, `vibration_peaks` | speeds to avoid, as indices into `all_speeds` |
| `good_speeds` | `[start, last, mean energy %]` index ranges into `all_speeds`, `last` included, by speed. Can be empty. |
| `good_angles` | the same into `all_angles`, best first. A range across 0° has `last` below `start`. |
| `symmetry_factor` | 0–100, or null for a flat map |
| `target_freqs` | frequencies (Hz, up to `max_freq`) of the motor profiles |
| `motor_profiles` | `[[angle, profile on target_freqs], ...]` for the two main angles |
| `global_motor_profile` | their weighted average |
| `motor_fr`, `motor_zeta`, `motor_res_idx` | the motors' main resonance above 30 Hz, its damping ratio, and its index into `target_freqs`. Each can be null. |
| `motor_above_range` | the strongest vibration reaches the top of `target_freqs`, so a stronger resonance may lie above |
| `cruise_windows` | whether the steps were analyzed from their constant-speed windows |
| `short_cruise_speeds`, `skipped_speeds` | speeds (mm/s) analyzed with half the usual window, and speeds left out, as their constant-speed stretch is too short |
| `main_angles` | [45, 135] for CoreXY, [0, 90] for Cartesian and CoreXZ |
| `motors`, `motors_config_differences` | the capture's motors, and the second motor's settings that differ from the first, `{"config": {...}, "registers": {"REG": {...}}}`, or null |
| `kinematics`, `accel`, `max_freq` | from the capture |

### `axes_map`

| Field | Meaning |
|---|---|
| `acceleration_data`, `velocity_data` | per machine axis X, Y, Z: `[time, [x, y, z]]`, low-pass filtered acceleration without gravity (mm/s²) and its velocity (mm/s) in the accelerometer's raw frame. A series over 1000 points is cut to 500 ranges, each as its first and last time with each component's minimum then maximum in it. |
| `gravity`, `noise_level` | mm/s² |
| `noise_verdict` | `fine`, `high` or `too_high` |
| `quality_status` | `{"status": "ok" \| "warning" \| "error", "messages": [...]}` |
| `peak_velocities_data` | per machine axis, `{"x", "y", "z"}` peak velocities |
| `direction_vectors`, `actual_directions` | per machine axis, the detected unit axis and the measured direction |
| `rotation_matrix`, `euler_angles` | the accelerometer's orientation, and roll/pitch/yaw in degrees, or null unless `map_state` is `complete` |
| `angle_errors`, `confidences` | per machine axis |
| `formatted_direction_vector` | the `axes_map` to configure, such as `y, z, -x`, or `unable to determine correctly!` or `no motion seen` |
| `map_state` | `complete`, `ambiguous` or `no_motion`. Only `complete` suggests a map. |
| `accel`, `current_axes_map` | from the capture |
| `extrapolated_axis` | 0–2 for a machine axis whose direction was computed, or null |
| `z_from_gravity` | whether that axis is Z, taken from gravity |
| `mirrored` | whether the three measured moves read as a mirror image |
| `rest_readings` | per machine axis, whether its velocity's baseline came from the capture's rest windows |
