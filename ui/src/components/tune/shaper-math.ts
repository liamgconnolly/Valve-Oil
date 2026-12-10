// Input shapers' impulses and frequency responses, for Bode-style views. Ported from Klipper's klippy/extras/shaper_defs.py.

export type Shaper = { A: number[]; T: number[] }

// Klipper's 2HUMP_EI and 3HUMP_EI: each impulse's time (in shaper periods) and amplitude as cubics in the damping ratio.
const HUMP2 = {
  t: [[0, 0, 0, 0], [0.4989, 0.1627, -0.54262, 6.1618], [0.99748, 0.18382, -1.5827, 8.1712], [1.4992, -0.09297, -0.28338, 1.8571]],
  a: [[0.16054, 0.76699, 2.2656, -1.2275], [0.33911, 0.45081, -2.5808, 1.7365], [0.34089, -0.61533, -0.68765, 0.42261], [0.15997, -0.60246, 1.0028, -0.93145]],
}
const HUMP3 = {
  t: [[0, 0, 0, 0], [0.49974, 0.23834, 0.44559, 12.472], [0.99849, 0.29808, -2.3646, 23.399], [1.4987, 0.10306, -2.0139, 17.032], [1.9996, -0.28231, 0.61536, 5.4045]],
  a: [[0.11275, 0.76632, 3.2916, -1.4438], [0.23698, 0.61164, -2.5785, 4.8522], [0.30008, -0.19062, -2.1456, 0.13744], [0.23775, -0.73297, 0.46885, -2.0865], [0.11244, -0.45439, 0.96382, -1.46]],
}
const poly = (c: number[], x: number) => c.reduceRight((acc, k) => acc * x + k, 0)

/** A Klipper shaper's impulse amplitudes A and times T (s) at frequency f (Hz) and damping ratio zeta. */
export function shaperDefs(name: string, f: number, zeta: number): Shaper {
  const df = Math.sqrt(1 - zeta ** 2)
  const td = 1 / (f * df)
  const K = Math.exp((-zeta * Math.PI) / df)
  switch (name.toLowerCase()) {
    case 'zv':
      return { A: [1, K], T: [0, 0.5 * td] }
    case 'zvd':
      return { A: [1, 2 * K, K ** 2], T: [0, 0.5 * td, td] }
    case 'mzv': {
      // Klipper's default MZV (n=3, t=0.75); its least-squares coefficients reduce to this closed form.
      const k = Math.exp((-0.75 * zeta * Math.PI) / df)
      const a1 = 1 - Math.SQRT1_2
      return { A: [a1, (Math.SQRT2 - 1) * k, a1 * k * k], T: [0, 0.375 * td, 0.75 * td] }
    }
    case 'ei': {
      const v = 1 / 20 // SHAPER_VIBRATION_REDUCTION
      const dr = zeta
      const a1 = 0.24968 + 0.24961 * v + (0.80008 + 1.23328 * v + (0.49599 + 3.17316 * v) * dr) * dr
      const a3 = 0.25149 + 0.21474 * v + (-0.83249 + 1.41498 * v + (0.85181 - 4.90094 * v) * dr) * dr
      const t2 = 0.4999 + ((0.46159 + 8.57843 * v) * v + ((4.26169 - 108.644 * v) * v + (1.75601 + 336.989 * v) * v * dr) * dr) * dr
      return { A: [a1, 1 - a1 - a3, a3], T: [0, t2 * td, td] }
    }
    case '2hump_ei':
    case '3hump_ei': {
      const c = name.toLowerCase() === '2hump_ei' ? HUMP2 : HUMP3
      return { A: c.a.map((r) => poly(r, zeta)), T: c.t.map((r) => poly(r, zeta) / f) }
    }
  }
  throw new Error(`Unknown shaper ${name}`) // i18n-ignore
}

/** H(f) = Σ A_i e^{-j2πf t_i} / Σ A_i: magnitude, magnitude in dB (floored at -120), and unwrapped phase in degrees
 * (NaN where |H| < 1e-6). */
export function shaperResponse({ A, T }: Shaper, freqs: number[]) {
  const sum = A.reduce((s, a) => s + a, 0)
  const mag: number[] = []
  const db: number[] = []
  const phase: number[] = []
  let prev = NaN
  for (const f of freqs) {
    let re = 0
    let im = 0
    for (let i = 0; i < A.length; i++) {
      const w = 2 * Math.PI * f * T[i]
      re += A[i] * Math.cos(w)
      im -= A[i] * Math.sin(w)
    }
    const m = Math.hypot(re, im) / sum
    // At an exact zero the phase is undefined: NaN, not drawn, and the next one unwraps against the last defined.
    let p = m < 1e-6 ? NaN : (Math.atan2(im, re) * 180) / Math.PI
    if (Number.isFinite(p)) {
      if (Number.isFinite(prev)) p -= 360 * Math.round((p - prev) / 360)
      prev = p
    }
    mag.push(m)
    db.push(20 * Math.log10(Math.max(m, 1e-6)))
    phase.push(p)
  }
  return { mag, db, phase }
}

// Ported from Klipper's klippy/extras/shaper_calibrate.py, line for line.

/** _estimate_shaper: the residual vibration left by a shaper on a damped oscillator, per test frequency (0..1). */
export function estimateShaper({ A, T }: Shaper, zeta: number, freqs: number[]) {
  const invD = 1 / A.reduce((s, a) => s + a, 0)
  const tn = T[T.length - 1]
  return freqs.map((f) => {
    const omega = 2 * Math.PI * f
    const omegaD = omega * Math.sqrt(1 - zeta ** 2)
    let S = 0
    let C = 0
    for (let i = 0; i < A.length; i++) {
      const w = A[i] * Math.exp(-zeta * omega * (tn - T[i]))
      S += w * Math.sin(omegaD * T[i])
      C += w * Math.cos(omegaD * T[i])
    }
    return Math.sqrt(S * S + C * C) * invD
  })
}

/** _estimate_remaining_vibrations: the share of the PSD above max/20 that the shaper leaves, and the per-bin values. */
export function remainingVibrations(shaper: Shaper, zeta: number, freqs: number[], psd: number[]) {
  const vals = estimateShaper(shaper, zeta, freqs)
  const threshold = Math.max(...psd) / 20 // SHAPER_VIBRATION_REDUCTION
  let remaining = 0
  let all = 0
  psd.forEach((p, i) => {
    remaining += Math.max(vals[i] * p - threshold, 0)
    all += Math.max(p - threshold, 0)
  })
  return { vibrations: remaining / all, vals }
}

/** _get_shaper_smoothing (mm) at an acceleration and square corner velocity. */
export function shaperSmoothing({ A, T }: Shaper, accel = 5000, scv = 5) {
  const halfAccel = accel * 0.5
  const invD = 1 / A.reduce((s, a) => s + a, 0)
  let ts = 0
  for (let i = 0; i < A.length; i++) ts += A[i] * T[i]
  ts *= invD
  let offset90 = 0
  let offset180 = 0
  for (let i = 0; i < A.length; i++) {
    if (T[i] >= ts) offset90 += A[i] * (scv + halfAccel * (T[i] - ts)) * (T[i] - ts)
    offset180 += A[i] * halfAccel * (T[i] - ts) ** 2
  }
  return Math.max(offset90 * invD * Math.SQRT2, offset180 * invD)
}

/** find_shaper_max_accel: the highest acceleration whose smoothing stays at or under 0.12 mm (Klipper's _bisect). */
export function maxAccel(shaper: Shaper, scv = 5) {
  const ok = (a: number) => shaperSmoothing(shaper, a, scv) <= 0.12
  let left = 1
  let right = 1
  if (!ok(1e-9)) return 0
  while (!ok(left)) {
    right = left
    left *= 0.5
  }
  if (right === left) while (ok(right)) right *= 2
  while (right - left > 1e-8) {
    const middle = (left + right) * 0.5
    if (ok(middle)) left = middle
    else right = middle
  }
  return left
}

/** dB floor for display: 60 dB under the peak keeps the useful range readable. */
export const DB_FLOOR = -60

/** Power ratios in dB (10·log10) relative to `ref` (default: the peak), floored at DB_FLOOR. */
export function psdDb(psd: number[], ref = Math.max(0, ...psd.filter(Number.isFinite))) {
  return psd.map((v) => Math.max(DB_FLOOR, 10 * Math.log10(v / ref)))
}

/** Ticks for a log axis: 1, 2 and 5 of each decade from lo to hi. */
export function logTicks(lo: number, hi: number) {
  const out: number[] = []
  for (let d = Math.floor(Math.log10(lo)); 10 ** d <= hi; d++)
    for (const m of [1, 2, 5]) {
      const v = Number((m * 10 ** d).toPrecision(6))
      if (v >= lo && v <= hi) out.push(v)
    }
  return out
}
