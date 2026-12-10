//! The toolhead's frequency response from the moves Klipper planned during the input shaper test (the capture's
//! `moves` record) and the accelerometer's samples.

use std::f64::consts::PI;

/// One row of the `moves` record: Klipper's `struct pull_move` without its start position. `start_v` is a speed and
/// `accel` is along `axes_r`, the move's unit direction.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Move {
    pub print_time: f64,
    pub move_t: f64,
    pub start_v: f64,
    pub accel: f64,
    pub axes_r: [f64; 3],
}

impl Move {
    /// A row of the record's fields: print_time, move_t, start_v, accel, x_r, y_r, z_r.
    pub fn from_row(row: &[f64]) -> Move {
        Move {
            print_time: row[0],
            move_t: row[1],
            start_v: row[2],
            accel: row[3],
            axes_r: [row[4], row[5], row[6]],
        }
    }

    fn along(&self, dir: [f64; 3]) -> f64 {
        self.axes_r.iter().zip(dir).map(|(r, d)| r * d).sum()
    }
}

/// The commanded velocity along dir at print time t: 0 outside every move. moves are sorted by print time.
fn velocity(moves: &[Move], dir: [f64; 3], t: f64) -> f64 {
    let i = moves.partition_point(|m| m.print_time <= t);
    if i == 0 {
        return 0.;
    }
    let m = &moves[i - 1];
    let dt = t - m.print_time;
    if dt > m.move_t {
        return 0.;
    }
    (m.start_v + m.accel * dt) * m.along(dir)
}

/// The commanded acceleration along dir averaged over each sample's interval, `(v(t + Ts/2) - v(t - Ts/2)) / Ts`,
/// with Ts the samples' mean interval. The average is what a sample holding its interval sees, and it keeps the
/// steps between half periods from aliasing.
pub fn commanded_accel(moves: &[Move], dir: [f64; 3], t: &[f64]) -> Vec<f64> {
    if t.len() < 2 {
        return vec![0.; t.len()];
    }
    let ts = (t[t.len() - 1] - t[0]) / (t.len() - 1) as f64;
    t.iter()
        .map(|&tn| (velocity(moves, dir, tn + ts / 2.) - velocity(moves, dir, tn - ts / 2.)) / ts)
        .collect()
}

/// A complex number.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct C {
    pub re: f64,
    pub im: f64,
}

impl C {
    pub const ZERO: C = C { re: 0., im: 0. };

    pub fn new(re: f64, im: f64) -> C {
        C { re, im }
    }

    /// e^{j phi}
    pub fn expj(phi: f64) -> C {
        C::new(phi.cos(), phi.sin())
    }

    pub fn conj(self) -> C {
        C::new(self.re, -self.im)
    }

    pub fn norm(self) -> f64 {
        self.re * self.re + self.im * self.im
    }

    pub fn abs(self) -> f64 {
        self.re.hypot(self.im)
    }

    pub fn arg(self) -> f64 {
        self.im.atan2(self.re)
    }

    pub fn scale(self, k: f64) -> C {
        C::new(self.re * k, self.im * k)
    }
}

impl std::ops::Add for C {
    type Output = C;
    fn add(self, o: C) -> C {
        C::new(self.re + o.re, self.im + o.im)
    }
}

impl std::ops::Sub for C {
    type Output = C;
    fn sub(self, o: C) -> C {
        C::new(self.re - o.re, self.im - o.im)
    }
}

impl std::ops::Mul for C {
    type Output = C;
    fn mul(self, o: C) -> C {
        C::new(self.re * o.re - self.im * o.im, self.re * o.im + self.im * o.re)
    }
}

impl std::ops::Div for C {
    type Output = C;
    fn div(self, o: C) -> C {
        (self * o.conj()).scale(1. / o.norm())
    }
}

/// Where each half period of the commanded acceleration along dir starts, and where the last one ends: each change
/// of the acceleration's sign. Rows without acceleration, as at a cruise, don't count.
fn half_periods(moves: &[Move], dir: [f64; 3]) -> Vec<f64> {
    let mut starts = vec![];
    let mut sign = 0.;
    let mut end = None;
    for m in moves {
        let a = m.accel * m.along(dir);
        if a == 0. || m.move_t <= 0. {
            continue;
        }
        if a.signum() != sign {
            starts.push(m.print_time);
            sign = a.signum();
        }
        end = Some(m.print_time + m.move_t);
    }
    starts.extend(end);
    starts
}

/// One point of the response: K cycles of the test.
#[derive(Clone, Debug, PartialEq)]
pub struct Point {
    /// The cycles' mean frequency, Hz.
    pub f: f64,
    /// The middle of the cycles, print time.
    pub t: f64,
    /// H1 = sum conj(X_b) Y_b / sum |X_b|^2 over the cycles b.
    pub h: C,
    /// The jackknife standard error of |H| over the cycles, and of its phase in degrees.
    pub se_mag: f64,
    pub se_deg: f64,
    /// gamma^2 = |sum conj(X_b) Y_b|^2 / (sum |X_b|^2 sum |Y_b|^2).
    pub coh: f64,
    /// The cycles averaged.
    pub m: usize,
    /// |H at 3f from this point's third harmonic / H of the fundamental at 3f| in dB, where the test reached 3f: a
    /// nonlinear response puts some of f's response at 3f, which the coherence doesn't see.
    pub distortion_db: Option<f64>,
}

/// Points measured under this fraction of the largest |X| are dropped.
const MASK: f64 = 1e-3;

/// The response of y to the commanded acceleration x at each group of k cycles of the test, both demodulated
/// cycle by cycle against the test's phase phi(t), which turns half a turn each half period (half_periods) and
/// grows linearly inside it. The test's frequency steps after every cycle (Klipper's `VibrationPulseTest`), so a
/// cycle is the longest stretch at one frequency.
pub fn chirp_h1(moves: &[Move], dir: [f64; 3], t: &[f64], x: &[f64], y: &[f64], k: usize) -> Vec<Point> {
    let bounds = half_periods(moves, dir);
    if t.len() < 2 {
        return vec![];
    }
    let half = (t[t.len() - 1] - t[0]) / (t.len() - 1) as f64 / 2.;
    // Each cycle's X, Y and their third harmonics.
    let mut cycles: Vec<[C; 4]> = vec![];
    let mut spans = vec![];
    for pair in bounds.windows(3).step_by(2) {
        let (t0, t1, t2) = (pair[0], pair[1], pair[2]);
        let mut sums = [C::ZERO; 4];
        let first = t.partition_point(|&v| v + half <= t0);
        let last = t.partition_point(|&v| v - half < t2);
        for n in first..last {
            let phi = if t[n] < t1 {
                PI * (t[n] - t0) / (t1 - t0)
            } else {
                PI * (1. + (t[n] - t1) / (t2 - t1))
            };
            // Each sample holds its interval; one at the cycle's edge counts for the part inside it, so that the
            // sum stays close to an integral over whole periods and the harmonics don't leak into each other.
            let weight = ((t[n] + half).min(t2) - (t[n] - half).max(t0)) / (2. * half);
            let (e1, e3) = (C::expj(-phi).scale(weight), C::expj(-3. * phi).scale(weight));
            sums[0] = sums[0] + e1.scale(x[n]);
            sums[1] = sums[1] + e1.scale(y[n]);
            sums[2] = sums[2] + e3.scale(x[n]);
            sums[3] = sums[3] + e3.scale(y[n]);
        }
        cycles.push(sums);
        spans.push((t0, t2));
    }
    let mut points = vec![];
    let mut thirds = vec![];
    for (group, span) in cycles.chunks_exact(k).zip(spans.chunks_exact(k)) {
        let (start, end) = (span[0].0, span[k - 1].1);
        let h1 = |xi: usize, yi: usize| {
            let sxy = group.iter().fold(C::ZERO, |s, c| s + c[xi].conj() * c[yi]);
            let sxx: f64 = group.iter().map(|c| c[xi].norm()).sum();
            let syy: f64 = group.iter().map(|c| c[yi].norm()).sum();
            (sxy, sxx, syy)
        };
        let (sxy, sxx, syy) = h1(0, 1);
        let h = sxy.scale(1. / sxx);
        let m = group.len() as f64;
        let leave_out: Vec<C> = group
            .iter()
            .map(|c| (sxy - c[0].conj() * c[1]).scale(1. / (sxx - c[0].norm())))
            .collect();
        let jackknife = |v: Vec<f64>| {
            let mean = v.iter().sum::<f64>() / m;
            ((m - 1.) / m * v.iter().map(|a| (a - mean).powi(2)).sum::<f64>()).sqrt()
        };
        let (sxy3, sxx3, _) = h1(2, 3);
        points.push(Point {
            f: k as f64 / (end - start),
            t: (start + end) / 2.,
            h,
            se_mag: jackknife(leave_out.iter().map(|g| g.abs()).collect()),
            se_deg: jackknife(leave_out.iter().map(|g| (*g / h).arg().to_degrees()).collect()),
            coh: if sxx * syy > 0. { sxy.norm() / (sxx * syy) } else { 0. },
            m: group.len(),
            distortion_db: None,
        });
        thirds.push((sxx, sxy3.scale(1. / sxx3)));
    }
    let largest = thirds.iter().fold(0f64, |a, (sxx, _)| a.max(sxx.sqrt()));
    let keep: Vec<bool> = thirds.iter().map(|(sxx, _)| sxx.sqrt() >= MASK * largest).collect();
    let mut kept: Vec<(Point, C)> = points
        .into_iter()
        .zip(thirds)
        .zip(keep)
        .filter(|(_, k)| *k)
        .map(|((p, (_, h3)), _)| (p, h3))
        .collect();
    kept.sort_by(|a, b| a.0.f.total_cmp(&b.0.f));
    let fs: Vec<f64> = kept.iter().map(|(p, _)| p.f).collect();
    let hs: Vec<C> = kept.iter().map(|(p, _)| p.h).collect();
    let top = fs.last().copied().unwrap_or(0.);
    kept.into_iter()
        .map(|(mut p, h3)| {
            let f3 = 3. * p.f;
            if f3 <= top {
                let i = fs.partition_point(|&f| f < f3).max(1);
                let w = (f3 - fs[i - 1]) / (fs[i] - fs[i - 1]);
                let fund = hs[i - 1].scale(1. - w) + hs[i].scale(w);
                p.distortion_db = Some(20. * (h3.abs() / fund.abs()).log10());
            }
            p
        })
        .collect()
}

/// The base-excited second-order plant at f, `P(s) = (2 zeta wn s + wn^2) / (s^2 + 2 zeta wn s + wn^2)`.
pub fn plant(fn_hz: f64, zeta: f64, f: f64) -> C {
    let r = f / fn_hz;
    C::new(1., 2. * zeta * r) / C::new(1. - r * r, 2. * zeta * r)
}

/// The constant delay between the commanded and the measured acceleration (the accelerometer's filter and the
/// clock sync), the axis sign, and the steps in the delay where the accelerometer's clock translation jumped.
#[derive(Clone, Debug, PartialEq)]
pub struct DelayFit {
    /// The delay before the first step, s.
    pub tau: f64,
    /// The phase at 0 Hz before it was snapped to 0 or 180 degrees.
    pub phi0_deg: f64,
    /// The measurement reads against the command: phi0 snapped to 180 degrees.
    pub flipped: bool,
    /// (print time, change of the delay in s) of each step.
    pub steps: Vec<(f64, f64)>,
    pub warnings: Vec<Warning>,
}

/// A warning about the response, for the UI to word: its code and its number.
#[derive(Clone, Debug, PartialEq)]
pub enum Warning {
    /// The fitted phase at 0 Hz is this many degrees from the 0 or 180 it was snapped to.
    PhaseOffset(f64),
    /// The delay, ms, is outside -1 to 10 ms.
    DelayOutOfRange(f64),
}

impl DelayFit {
    /// The delay at print time t.
    pub fn delay(&self, t: f64) -> f64 {
        self.tau
            + self
                .steps
                .iter()
                .filter(|(at, _)| t >= *at)
                .map(|(_, d)| d)
                .sum::<f64>()
    }

    /// The point's response with the delay and the sign taken out.
    pub fn correct(&self, p: &Point) -> C {
        let h = p.h * C::expj(2. * PI * p.f * self.delay(p.t));
        if self.flipped {
            h.scale(-1.)
        } else {
            h
        }
    }
}

/// The delay is fitted from this frequency up to DELAY_TOP times the resonance, where the plant's phase is small
/// and known, on points of at least MIN_CYCLES cycles and MIN_COHERENCE.
pub const DELAY_LOW: f64 = 12.;
pub const DELAY_TOP: f64 = 0.6;
const MIN_CYCLES: usize = 8;
const MIN_COHERENCE: f64 = 0.9;
/// A jump in the clock translation larger than this, s, is a step in the delay.
const STEP_SECONDS: f64 = 0.05e-3;
/// Points on each side of a step the phase residual finds.
const STEP_POINTS: usize = 5;

/// Weighted least squares of r = phi0 - 2 pi f tau on (f, r, w), with phi0 given or fitted: (phi0, tau, standard
/// error of tau, chi^2).
fn fit_line(pts: &[(f64, f64, f64)], phi0: Option<f64>) -> (f64, f64, f64, f64) {
    let sum = |g: &dyn Fn(&(f64, f64, f64)) -> f64| pts.iter().map(g).sum::<f64>();
    let (sw, swf, swff) = (sum(&|p| p.2), sum(&|p| p.2 * p.0), sum(&|p| p.2 * p.0 * p.0));
    let (swr, swfr) = (sum(&|p| p.2 * p.1), sum(&|p| p.2 * p.0 * p.1));
    let (a, b, var_b) = match phi0 {
        Some(a) => (a, (swfr - a * swf) / swff, 1. / swff),
        None => {
            let det = sw * swff - swf * swf;
            let b = (sw * swfr - swf * swr) / det;
            ((swr - b * swf) / sw, b, sw / det)
        }
    };
    let chi2 = sum(&|p| p.2 * (p.1 - a - b * p.0).powi(2));
    (a, -b / (2. * PI), var_b.sqrt() / (2. * PI), chi2)
}

/// Steps in the clock translation (time base, chip clock, seconds per tick) from one record to the next: where the
/// new translation puts the chip's clock away from where the last one put it.
fn timebase_steps(timebase: &[[f64; 3]]) -> Vec<(f64, f64)> {
    timebase
        .windows(2)
        .filter_map(|w| {
            let [t0, c0, inv0] = w[0];
            let [t1, c1, _] = w[1];
            let jump = t1 - (t0 + (c1 - c0) * inv0);
            (jump.abs() > STEP_SECONDS).then_some((t1, jump))
        })
        .collect()
}

/// The delay, sign and steps from the points between DELAY_LOW and DELAY_TOP times fr, against the plant at fr and
/// zeta. Steps come from the timebase records; without them, from a sustained shift of the phase residual of more
/// than 3 standard errors along the sweep. None with fewer than 3 points to fit.
pub fn fit_delay(points: &[Point], fr: f64, zeta: f64, timebase: Option<&[[f64; 3]]>) -> Option<DelayFit> {
    let mut band: Vec<&Point> = points
        .iter()
        .filter(|p| p.f >= DELAY_LOW && p.f <= DELAY_TOP * fr && p.m >= MIN_CYCLES && p.coh >= MIN_COHERENCE)
        .filter(|p| p.se_deg.is_finite() && p.h.abs().is_finite())
        .collect();
    if band.len() < 3 {
        return None;
    }
    band.sort_by(|a, b| a.f.total_cmp(&b.f));
    // (f, unwrapped phase of H / P, weight), and each point's time.
    let mut pts = vec![];
    let mut last = 0.;
    for p in &band {
        let mut r = (p.h / plant(fr, zeta, p.f)).arg();
        if !pts.is_empty() {
            r += 2. * PI * ((last - r) / (2. * PI)).round();
        }
        last = r;
        pts.push((p.f, r, 1. / p.se_deg.to_radians().max(1e-6).powi(2)));
    }
    let times: Vec<f64> = band.iter().map(|p| p.t).collect();
    let with_steps = |steps: &[(f64, f64)]| -> Vec<(f64, f64, f64)> {
        pts.iter()
            .zip(&times)
            .map(|(&(f, r, w), &t)| {
                let d: f64 = steps.iter().filter(|(at, _)| t >= *at).map(|(_, d)| d).sum();
                (f, r + 2. * PI * f * d, w)
            })
            .collect()
    };
    let mut steps = timebase.map(timebase_steps).unwrap_or_default();
    let (phi0, _, _, _) = fit_line(&with_steps(&steps), None);
    let wrapped = phi0 - 2. * PI * ((phi0 + PI) / (2. * PI)).floor();
    let flipped = wrapped.abs() > PI / 2.;
    let snap = if flipped { PI } else { 0. };
    let fixed = snap + 2. * PI * ((phi0 - snap) / (2. * PI)).round();
    let mut warnings = vec![];
    let off = (phi0 - fixed).to_degrees();
    if off.abs() > 20. {
        warnings.push(Warning::PhaseOffset(off));
    }
    if timebase.is_none() && pts.len() >= 2 * STEP_POINTS {
        let best = (STEP_POINTS..=pts.len() - STEP_POINTS)
            .map(|s| {
                let left = fit_line(&pts[..s], Some(fixed));
                let right = fit_line(&pts[s..], Some(fixed));
                (left.3 + right.3, s, left, right)
            })
            .min_by(|a, b| a.0.total_cmp(&b.0));
        if let Some((_, s, left, right)) = best {
            let size = right.1 - left.1;
            if size.abs() > STEP_SECONDS && size.abs() > 3. * left.2.hypot(right.2) {
                steps.push(((times[s - 1] + times[s]) / 2., size));
            }
        }
    }
    let (_, tau, _, _) = fit_line(&with_steps(&steps), Some(fixed));
    if !(-1e-3..=10e-3).contains(&tau) {
        warnings.push(Warning::DelayOutOfRange(tau * 1e3));
    }
    Some(DelayFit {
        tau,
        phi0_deg: off + snap.to_degrees(),
        flipped,
        steps,
        warnings,
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    fn along_x(print_time: f64, move_t: f64, start_v: f64, accel: f64) -> Move {
        Move {
            print_time,
            move_t,
            start_v,
            accel,
            axes_r: [1., 0., 0.],
        }
    }

    #[test]
    fn commanded_accel_is_averaged_over_each_sample() {
        let moves = [along_x(1., 0.1, 0., 1000.)];
        let fs = 1000.;
        // Samples at 0.9 s .. 1.2 s, with one 0.25 sample after the move starts at 1.0 s.
        let t: Vec<f64> = (0..300).map(|n| 0.9 + 0.00025 + n as f64 / fs).collect();
        let x = commanded_accel(&moves, [1., 0., 0.], &t);
        for (tn, xn) in t.iter().zip(&x) {
            if *tn < 0.999 {
                assert_eq!(*xn, 0.);
            } else if *tn > 1.001 && *tn < 1.099 {
                assert!((xn - 1000.).abs() < 1e-6, "{tn} {xn}");
            }
        }
        // The sample at 1.00025 s covers 0.99975 .. 1.00075 s: 0.75 of it is inside the move.
        let straddling = t.iter().position(|tn| (tn - 1.00025).abs() < 1e-9).unwrap();
        assert!((x[straddling] - 750.).abs() < 1e-6, "{}", x[straddling]);
        // Along Y, nothing.
        assert!(commanded_accel(&moves, [0., 1., 0.], &t).iter().all(|v| *v == 0.));
    }

    /// Klipper's vibration test (shaketune.py `pulse_test`): (end time, acceleration, frequency) of each half period.
    fn pulse_test(freq_start: f64, freq_end: f64, accel_per_hz: f64, hz_per_sec: f64) -> Vec<(f64, f64, f64)> {
        let (mut freq, mut sign, mut t) = (freq_start, 1., 0.);
        let mut result = vec![];
        while freq <= freq_end + 0.000001 {
            let t_seg = 0.25 / freq;
            let accel = accel_per_hz * freq;
            t += t_seg;
            result.push((t, sign * accel, freq));
            t += t_seg;
            result.push((t, -sign * accel, freq));
            freq += 2. * t_seg * hz_per_sec;
            sign = -sign;
        }
        result
    }

    /// The slow sweep on top of it (shaketune.py `sweeping_test`).
    fn sweeping_test(seq: &[(f64, f64, f64)], sweeping_accel: f64, sweeping_period: f64) -> Vec<(f64, f64, f64)> {
        let mut accel_fraction = 2f64.sqrt() * 0.125;
        let mut t_rem = sweeping_period * accel_fraction;
        let (mut result, mut last_t, mut sig) = (vec![], 0., 1.);
        accel_fraction += 0.25;
        for &(next_t, accel, freq) in seq {
            let mut t_seg = next_t - last_t;
            while t_rem <= t_seg {
                last_t += t_rem;
                result.push((last_t, accel + sweeping_accel * sig, freq));
                t_seg -= t_rem;
                t_rem = sweeping_period * accel_fraction;
                accel_fraction = 0.5;
                sig = -sig;
            }
            t_rem -= t_seg;
            result.push((next_t, accel + sweeping_accel * sig, freq));
            last_t = next_t;
        }
        result
    }

    /// The sequence as an ideal planner queues it: a row per segment, split where the velocity changes sign.
    fn planned(seq: &[(f64, f64, f64)], start: f64) -> Vec<Move> {
        let (mut moves, mut v, mut last_t) = (vec![], 0f64, 0.);
        for &(next_t, accel, _) in seq {
            let v_end = v + accel * (next_t - last_t);
            let pieces = if v * v_end < 0. {
                let t_zero = last_t - v / accel;
                vec![(last_t, t_zero, v), (t_zero, next_t, 0.)]
            } else {
                vec![(last_t, next_t, v)]
            };
            for (t0, t1, v0) in pieces {
                let sign = if v0 != 0. { v0.signum() } else { accel.signum() };
                moves.push(Move {
                    print_time: start + t0,
                    move_t: t1 - t0,
                    start_v: v0.abs(),
                    accel: accel * sign,
                    axes_r: [sign, 0., 0.],
                });
            }
            v = v_end;
            last_t = next_t;
        }
        moves
    }

    const FS: f64 = 1600.;

    /// A recorded test from freq_start to freq_end at 150 mm/s^2 per Hz and 1 Hz/s with the sweep: the moves, the
    /// sample times and the commanded acceleration.
    pub(crate) fn chirp(freq_start: f64, freq_end: f64) -> (Vec<Move>, Vec<f64>, Vec<f64>) {
        let seq = sweeping_test(&pulse_test(freq_start, freq_end, 150., 1.), 400., 1.2);
        let moves = planned(&seq, 10.);
        let n = (seq.last().unwrap().0 * FS) as usize;
        let t: Vec<f64> = (0..n).map(|i| 10. + i as f64 / FS).collect();
        let x = commanded_accel(&moves, [1., 0., 0.], &t);
        (moves, t, x)
    }

    /// The base-excited second-order plant, bilinear with the resonance prewarped: (b, a).
    pub(crate) fn plant_filter(fn_hz: f64, zeta: f64) -> ([f64; 3], [f64; 3]) {
        let wn = 2. * PI * fn_hz;
        let k = wn / (wn / FS / 2.).tan();
        let b = [2. * zeta * wn * k + wn * wn, 2. * wn * wn, wn * wn - 2. * zeta * wn * k];
        let a = [
            k * k + 2. * zeta * wn * k + wn * wn,
            2. * wn * wn - 2. * k * k,
            k * k - 2. * zeta * wn * k + wn * wn,
        ];
        (b, a)
    }

    pub(crate) fn filter((b, a): ([f64; 3], [f64; 3]), x: &[f64]) -> Vec<f64> {
        let mut y = vec![0.; x.len()];
        for n in 0..x.len() {
            let at = |v: &[f64], k: usize| if n >= k { v[n - k] } else { 0. };
            y[n] = (b[0] * x[n] + b[1] * at(x, 1) + b[2] * at(x, 2) - a[1] * at(&y, 1) - a[2] * at(&y, 2)) / a[0];
        }
        y
    }

    /// The filter's response at f.
    fn filter_response((b, a): ([f64; 3], [f64; 3]), f: f64) -> C {
        let z1 = C::expj(-2. * PI * f / FS);
        let z2 = z1 * z1;
        let num = C::new(b[0], 0.) + z1.scale(b[1]) + z2.scale(b[2]);
        let den = C::new(a[0], 0.) + z1.scale(a[1]) + z2.scale(a[2]);
        num / den
    }

    /// Gaussian noise (SplitMix64 and Box-Muller).
    struct Noise(u64);

    impl Noise {
        fn uniform(&mut self) -> f64 {
            self.0 = self.0.wrapping_add(0x9e3779b97f4a7c15);
            let mut z = self.0;
            z = (z ^ (z >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94d049bb133111eb);
            ((z ^ (z >> 31)) >> 11) as f64 / (1u64 << 53) as f64
        }

        fn gauss(&mut self) -> f64 {
            let u = self.uniform().max(1e-300);
            (-2. * u.ln()).sqrt() * (2. * PI * self.uniform()).cos()
        }
    }

    fn rms(v: &[f64]) -> f64 {
        (v.iter().map(|a| a * a).sum::<f64>() / v.len() as f64).sqrt()
    }

    fn with_noise(y: &[f64], snr_db: f64, seed: u64) -> Vec<f64> {
        let sigma = rms(y) / 10f64.powf(snr_db / 20.);
        let mut noise = Noise(seed);
        y.iter().map(|v| v + sigma * noise.gauss()).collect()
    }

    /// The points' response at f, interpolated.
    fn at(points: &[Point], f: f64) -> (C, &Point) {
        let i = points.partition_point(|p| p.f < f).clamp(1, points.len() - 1);
        let (p0, p1) = (&points[i - 1], &points[i]);
        let w = (f - p0.f) / (p1.f - p0.f);
        (p0.h.scale(1. - w) + p1.h.scale(w), p1)
    }

    fn db(h: C) -> f64 {
        20. * h.abs().log10()
    }

    #[test]
    fn the_same_signal_reads_as_one() {
        let (moves, t, x) = chirp(10., 200.);
        let points = chirp_h1(&moves, [1., 0., 0.], &t, &x, &x, 8);
        assert!(points.len() > 1000, "{}", points.len());
        assert!(points[0].f < 11. && points.last().unwrap().f > 195.);
        for p in &points {
            assert!(db(p.h).abs() < 0.05 && p.h.arg().abs() < 1e-6, "{p:?}");
            assert!((p.coh - 1.).abs() < 1e-9 && p.m == 8);
        }
    }

    #[test]
    fn a_delay_of_three_samples_reads_as_its_phase() {
        let (moves, t, x) = chirp(10., 200.);
        let mut y = vec![0.; 3];
        y.extend_from_slice(&x[..x.len() - 3]);
        let points = chirp_h1(&moves, [1., 0., 0.], &t, &x, &y, 8);
        let band: Vec<&Point> = points.iter().filter(|p| p.f > 12.).collect();
        for p in &band {
            let want = -360. * p.f * 3. / FS;
            assert!((p.h.arg().to_degrees() - want).abs() < 1., "{p:?} {want}");
        }
        // The delay of a line through 0.
        let num: f64 = band.iter().map(|p| -p.h.arg() * p.f).sum();
        let den: f64 = band.iter().map(|p| 2. * PI * p.f * p.f).sum();
        assert!((num / den * FS - 3.).abs() < 0.01, "{}", num / den * FS);
    }

    #[test]
    fn a_resonance_reads_as_the_plant_with_its_standard_error() {
        let (moves, t, x) = chirp(10., 200.);
        // At zeta 0.03 the resonance's ringing lasts 0.1 s, so at 1 Hz/s the plant lags the sweep by about 0.1 Hz:
        // its phase at the resonance is some 4 degrees late, and only the magnitude is checked.
        for (zeta, checks) in [(0.1, &[25., 50., 100.][..]), (0.03, &[50.][..])] {
            let y = with_noise(&filter(plant_filter(50., zeta), &x), 30., 1);
            let points = chirp_h1(&moves, [1., 0., 0.], &t, &x, &y, 8);
            for &f in checks {
                let (h, _) = at(&points, f);
                let want = plant(50., zeta, f);
                assert!(
                    (db(h) - db(want)).abs() < 0.5,
                    "zeta {zeta} {f} Hz: {} dB, want {}",
                    db(h),
                    db(want)
                );
                let deg = (h / want).arg().to_degrees();
                assert!(zeta < 0.05 || deg.abs() < 3., "zeta {zeta} {f} Hz: {deg} deg off");
            }
            // The jackknife's standard error against Bendat and Piersol's from the coherence.
            let mut ratios: Vec<f64> = points
                .iter()
                .filter(|p| p.coh < 1. && p.coh > 0.)
                .map(|p| {
                    let m = p.m as f64;
                    let formula = ((1. - p.coh) / (2. * m * p.coh)).sqrt() * p.h.abs();
                    p.se_mag / formula
                })
                .collect();
            ratios.sort_by(f64::total_cmp);
            let median = ratios[ratios.len() / 2];
            assert!(median > 0.5 && median < 2., "zeta {zeta}: median ratio {median}");
        }
    }

    #[test]
    fn noise_lowers_the_coherence_and_the_error_covers_the_truth() {
        let (moves, t, x) = chirp(10., 200.);
        let filter_ab = plant_filter(50., 0.1);
        let y = with_noise(&filter(filter_ab, &x), 0., 2);
        let points = chirp_h1(&moves, [1., 0., 0.], &t, &x, &y, 8);
        let mean_coh = points.iter().map(|p| p.coh).sum::<f64>() / points.len() as f64;
        assert!(mean_coh < 0.7, "{mean_coh}");
        let covered = points
            .iter()
            .filter(|p| (p.h.abs() - filter_response(filter_ab, p.f).abs()).abs() <= 2. * p.se_mag)
            .count();
        let share = covered as f64 / points.len() as f64;
        assert!(share >= 0.9, "{share}");
    }

    #[test]
    fn pure_noise_has_the_coherence_of_its_averages() {
        let (moves, t, x) = chirp(10., 60.);
        let seeds = 20;
        let mut total = 0.;
        for seed in 0..seeds {
            let mut noise = Noise(100 + seed);
            let y: Vec<f64> = x.iter().map(|_| noise.gauss()).collect();
            let points = chirp_h1(&moves, [1., 0., 0.], &t, &x, &y, 16);
            assert!(points.iter().all(|p| p.m == 16));
            total += points.iter().map(|p| p.coh).sum::<f64>() / points.len() as f64;
        }
        let mean = total / seeds as f64;
        assert!((mean - 1. / 16.).abs() < 0.02, "{mean}");
    }

    #[test]
    fn distortion_shows_at_three_times_the_frequency() {
        let (moves, t, x) = chirp(10., 200.);
        let linear = filter(plant_filter(50., 0.1), &x);
        let peak = linear.iter().fold(0f64, |m, v| m.max(v.abs()));
        let distorted: Vec<f64> = linear.iter().map(|v| v + 0.02 * v * v * v / (peak * peak)).collect();
        let clean = chirp_h1(&moves, [1., 0., 0.], &t, &x, &linear, 8);
        let points = chirp_h1(&moves, [1., 0., 0.], &t, &x, &distorted, 8);
        for (p, q) in points.iter().zip(&clean) {
            assert!((db(p.h) - db(q.h)).abs() < 0.2, "{p:?} {q:?}");
        }
        let near = |f: f64, ps: &[Point]| at(ps, f).1.distortion_db.unwrap();
        // At the resonance the large response puts 3f into y, which the sweep measures at 150 Hz without it.
        assert!(near(50., &points).abs() > 1., "{}", near(50., &points));
        assert!(near(50., &clean).abs() < 1., "{}", near(50., &clean));
        assert!(points
            .iter()
            .filter(|p| p.f * 3. > points.last().unwrap().f)
            .all(|p| p.distortion_db.is_none()));
    }

    /// The test from 10 to 60 Hz through the plant at 50 Hz, zeta 0.1, 2.5 ms late with noise at 30 dB, its sign
    /// flipped when negate. From step's print time on, the accelerometer's clock translation moves by its second
    /// value, so the samples' times do. Returns the points and the timebase records, one per 0.5 s.
    fn delayed(negate: bool, step: Option<(f64, f64)>) -> (Vec<Point>, Vec<[f64; 3]>) {
        let (moves, t, x) = chirp(10., 60.);
        let mut y = vec![0.; 4];
        y.extend_from_slice(&filter(plant_filter(50., 0.1), &x)[..x.len() - 4]);
        let mut y = with_noise(&y, 30., 3);
        if negate {
            y.iter_mut().for_each(|v| *v = -*v);
        }
        let shift = |tn: f64| step.filter(|(at, _)| tn >= *at).map_or(0., |(_, d)| d);
        let labels: Vec<f64> = t.iter().map(|&tn| tn + shift(tn)).collect();
        let x = commanded_accel(&moves, [1., 0., 0.], &labels);
        let timebase = (0..t.len())
            .step_by(800)
            .map(|n| [labels[n], n as f64, 1. / FS])
            .collect();
        (chirp_h1(&moves, [1., 0., 0.], &labels, &x, &y, 8), timebase)
    }

    #[test]
    fn the_delay_and_the_axis_sign_are_found() {
        for negate in [false, true] {
            let (points, timebase) = delayed(negate, None);
            let fit = fit_delay(&points, 50., 0.1, Some(&timebase)).unwrap();
            assert!((fit.tau - 2.5e-3).abs() < 0.1e-3, "{fit:?}");
            assert_eq!(fit.flipped, negate, "{fit:?}");
            assert!(fit.steps.is_empty() && fit.warnings.is_empty(), "{fit:?}");
            // Without the timebase records, the phase residual finds no step either.
            assert!(fit_delay(&points, 50., 0.1, None).unwrap().steps.is_empty());
            // Corrected, the response is the plant's.
            for p in points.iter().filter(|p| p.f > 12. && p.f < 55.) {
                let off = (fit.correct(p) / plant(50., 0.1, p.f)).arg().to_degrees();
                assert!(off.abs() < 3., "{p:?} {off}");
            }
        }
    }

    #[test]
    fn a_time_base_step_is_found_and_both_sides_corrected() {
        let step_at = 10. + 10.;
        for with_timebase in [true, false] {
            let (points, timebase) = delayed(false, Some((step_at, 0.5e-3)));
            let fit = fit_delay(&points, 50., 0.1, with_timebase.then_some(&timebase[..])).unwrap();
            assert!((fit.tau - 2.5e-3).abs() < 0.1e-3, "{with_timebase} {fit:?}");
            assert_eq!(fit.steps.len(), 1, "{with_timebase} {fit:?}");
            let (at, size) = fit.steps[0];
            assert!((at - step_at).abs() < 1., "{with_timebase} {fit:?}");
            assert!((size - 0.5e-3).abs() < 0.1e-3, "{with_timebase} {fit:?}");
            for p in points.iter().filter(|p| p.f > 12. && p.f < 30.) {
                let off = (fit.correct(p) / plant(50., 0.1, p.f)).arg().to_degrees();
                assert!(off.abs() < 3., "{with_timebase} {p:?} {off}");
            }
        }
    }

    /// Welch's H1 with a Hann window of nfft and half overlap, a stationary-data cross-check: (f, H, coherence,
    /// n_eff), n_eff = (sum_k Sxx_k)^2 / sum_k Sxx_k^2, the segments that carried the bin.
    fn welch_h1(x: &[f64], y: &[f64], fs: f64, nfft: usize) -> Vec<(f64, C, f64, f64)> {
        use rustfft::num_complex::Complex;
        let fft = rustfft::FftPlanner::new().plan_fft_forward(nfft);
        let window: Vec<f64> = (0..nfft)
            .map(|i| 0.5 - 0.5 * (2. * PI * i as f64 / nfft as f64).cos())
            .collect();
        let bins = nfft / 2 + 1;
        let (mut sxy, mut sxx, mut syy, mut sxx2) =
            (vec![C::ZERO; bins], vec![0.; bins], vec![0.; bins], vec![0.; bins]);
        let spectrum = |v: &[f64]| {
            let mut buf: Vec<Complex<f64>> = v.iter().zip(&window).map(|(a, w)| Complex::new(a * w, 0.)).collect();
            fft.process(&mut buf);
            buf.into_iter()
                .take(bins)
                .map(|c| C::new(c.re, c.im))
                .collect::<Vec<C>>()
        };
        let mut start = 0;
        while start + nfft <= x.len() {
            let (xs, ys) = (spectrum(&x[start..start + nfft]), spectrum(&y[start..start + nfft]));
            for b in 0..bins {
                sxy[b] = sxy[b] + xs[b].conj() * ys[b];
                sxx[b] += xs[b].norm();
                syy[b] += ys[b].norm();
                sxx2[b] += xs[b].norm().powi(2);
            }
            start += nfft / 2;
        }
        (0..bins)
            .map(|b| {
                let f = b as f64 * fs / nfft as f64;
                (
                    f,
                    sxy[b].scale(1. / sxx[b]),
                    sxy[b].norm() / (sxx[b] * syy[b]),
                    sxx[b] * sxx[b] / sxx2[b],
                )
            })
            .collect()
    }

    #[test]
    fn welchs_estimate_agrees_but_rests_on_few_segments() {
        let (moves, t, x) = chirp(10., 60.);
        let y = filter(plant_filter(50., 0.1), &x);
        let points = chirp_h1(&moves, [1., 0., 0.], &t, &x, &y, 8);
        let welch = welch_h1(&x, &y, FS, 1024);
        for f in [25., 40., 50.] {
            let &(fw, hw, _, n_eff) = welch.iter().find(|w| w.0 >= f).unwrap();
            let (h, _) = at(&points, fw);
            assert!((db(hw) - db(h)).abs() < 1., "{f}: {} {}", db(hw), db(h));
            // The sweep passes a 1.6 Hz bin in about 1.6 s, about 5 overlapping segments; the slow sweep and the
            // harmonics of lower frequencies add some, but too few to make its coherence mean much.
            assert!(n_eff < 15., "{f}: {n_eff}");
        }
    }

    #[test]
    fn rows_split_as_the_trapq_splits_them_read_the_same() {
        // Each segment in two rows of its acceleration with a short cruise row between them.
        let (moves, t, x) = chirp(10., 60.);
        let mut split = vec![];
        for m in &moves {
            let half = m.move_t / 2.;
            let v_mid = m.start_v + m.accel * half;
            split.push(Move { move_t: half, ..*m });
            split.push(Move {
                print_time: m.print_time + half,
                move_t: 1e-7,
                start_v: v_mid,
                accel: 0.,
                ..*m
            });
            split.push(Move {
                print_time: m.print_time + half + 1e-7,
                move_t: half - 1e-7,
                start_v: v_mid,
                ..*m
            });
        }
        let xs = commanded_accel(&split, [1., 0., 0.], &t);
        let points = chirp_h1(&split, [1., 0., 0.], &t, &xs, &x, 8);
        assert_eq!(points.len(), chirp_h1(&moves, [1., 0., 0.], &t, &x, &x, 8).len());
        for p in &points {
            assert!(db(p.h).abs() < 0.05 && p.h.arg().abs() < 0.01, "{p:?}");
        }
    }

    #[test]
    fn a_low_resonance_leaves_no_band_for_the_delay() {
        let (points, _) = delayed(false, None);
        assert!(fit_delay(&points, 18., 0.1, None).is_none());
    }
}
