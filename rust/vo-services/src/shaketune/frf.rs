//! The toolhead's frequency response from the moves Klipper planned during the input shaper test (the capture's
//! `moves` record) and the accelerometer's samples.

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

#[cfg(test)]
mod tests {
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
}
