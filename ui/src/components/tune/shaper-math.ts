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

/** H(f) = Σ A_i e^{-j2πf t_i} / Σ A_i: magnitude, magnitude in dB (floored at -120), and unwrapped phase in degrees. */
export function shaperResponse({ A, T }: Shaper, freqs: number[]) {
  const sum = A.reduce((s, a) => s + a, 0)
  const mag: number[] = []
  const db: number[] = []
  const phase: number[] = []
  let prev = 0
  for (const f of freqs) {
    let re = 0
    let im = 0
    for (let i = 0; i < A.length; i++) {
      const w = 2 * Math.PI * f * T[i]
      re += A[i] * Math.cos(w)
      im -= A[i] * Math.sin(w)
    }
    const m = Math.hypot(re, im) / sum
    let p = (Math.atan2(im, re) * 180) / Math.PI
    if (phase.length) p -= 360 * Math.round((p - prev) / 360)
    prev = p
    mag.push(m)
    db.push(20 * Math.log10(Math.max(m, 1e-6)))
    phase.push(p)
  }
  return { mag, db, phase }
}

/** A power spectrum in dB (10·log10), floored 80 dB under its peak so zeros stay drawable. */
export function psdDb(psd: number[]) {
  const max = Math.max(0, ...psd.filter(Number.isFinite))
  const floor = max > 0 ? max * 1e-8 : 1e-12
  return psd.map((v) => 10 * Math.log10(Math.max(v, floor)))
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
