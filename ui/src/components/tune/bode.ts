// Combined plant x shaper Bode views and the shaper tuner's pure state.
import { applyShaperCommand, type Frf } from './shaketune'
import { maxAccel, remainingVibrations, shaperDefs, shaperResponse, shaperSmoothing } from './shaper-math'

export type Bode = { db: number[]; phase: number[] }

/** The measured plant, vo-services' `frf`: its delay (delay_s) and axis sign already taken out. */
export type { Frf }

/**
 * Whether the measured plant has been checked against a printer's (gain, delay, coherence). Until then the tuner uses
 * only the model plant, even when a result carries `frf`.
 */
export const MEASURED_PLANT_GATE_PASSED = false

/** Unwrapped degrees, each against the last finite value before it; NaN stays NaN. */
const unwrap = (p: number[]) => {
  let last = NaN
  for (let i = 0; i < p.length; i++) {
    if (!Number.isFinite(p[i])) continue
    if (Number.isFinite(last)) p[i] -= 360 * Math.round((p[i] - last) / 360)
    last = p[i]
  }
  return p
}

/** Base-excitation second order P(s) = (2ζωn s + ωn²) / (s² + 2ζωn s + ωn²), in dB and unwrapped degrees. */
export function plantModel(fn: number, zeta: number, freqs: number[]): Bode {
  const db: number[] = []
  const phase: number[] = []
  for (const f of freqs) {
    const r = f / fn // s/ωn = j r
    const num = [1, 2 * zeta * r]
    const den = [1 - r * r, 2 * zeta * r]
    db.push(20 * Math.log10(Math.hypot(...num) / Math.hypot(...den)))
    phase.push(((Math.atan2(num[1], num[0]) - Math.atan2(den[1], den[0])) * 180) / Math.PI)
  }
  return { db, phase: unwrap(phase) }
}

/** P·H_s: magnitudes multiply (dB add), phases add. */
export const combined = (plant: Bode, shaper: Bode): Bode => ({ db: plant.db.map((v, i) => v + shaper.db[i]), phase: plant.phase.map((v, i) => v + shaper.phase[i]) })

/**
 * Predicted vibrations, smoothing (mm) and max_accel for one shaper, as Klipper's fit_shaper scores it: vibrations are
 * the worst of TEST_DAMPING_RATIOS over the PSD up to max_freq (200 Hz).
 */
export function predict(name: string, f0: number, zeta: number, freqs: number[], psd: number[], scv = 5, maxFreq = 200) {
  const s = shaperDefs(name, f0, zeta)
  const n = freqs.filter((f) => f <= maxFreq).length
  const vibrations = Math.max(...[0.075, 0.1, 0.15].map((dr) => remainingVibrations(s, dr, freqs.slice(0, n), psd.slice(0, n)).vibrations))
  return { vibrations, smoothing: shaperSmoothing(s, 5000, scv), maxAccel: maxAccel(s, scv) }
}

/** Klipper's shaper_defs min_freq and max_damping_ratio per type. */
export const SHAPER_LIMITS: Record<string, { minFreq: number; maxDamping: number }> = {
  zv: { minFreq: 21, maxDamping: 0.99 },
  mzv: { minFreq: 23, maxDamping: 0.99 },
  zvd: { minFreq: 29, maxDamping: 0.99 },
  ei: { minFreq: 29, maxDamping: 0.4 },
  '2hump_ei': { minFreq: 39, maxDamping: 0.3 },
  '3hump_ei': { minFreq: 48, maxDamping: 0.2 },
}
export const TUNER_MAX_FREQ = 150

/** The shaper the tuner opens on: the fitted one's, MZV without one, null for a shaper it has no limits for. */
export function tunerShaper(initial: { name: string } | null): string | null {
  const name = initial?.name.toLowerCase() ?? 'mzv'
  return name in SHAPER_LIMITS ? name : null
}

export type TunerInput = { axis: string; type: string; freq: number; zeta: number; freqs: number[]; psd: number[]; scv?: number | null }

/** Clamped settings, the Apply command and the predicted stats for the tuner's current values. */
export function tunerState(i: TunerInput) {
  const lim = SHAPER_LIMITS[i.type.toLowerCase()]
  const freq = Math.min(TUNER_MAX_FREQ, Math.max(lim.minFreq, Math.round(i.freq * 5) / 5))
  const zeta = Math.min(lim.maxDamping, Math.max(0.01, i.zeta))
  return { freq, zeta, command: applyShaperCommand(i.axis, i.type, freq, zeta), ...predict(i.type, freq, zeta, i.freqs, i.psd, i.scv ?? 5) }
}

/** The plant on `freqs`: the measured H1c when given, else the model from fr and ζ. Coherence is null for the model. */
export function plantOn(freqs: number[], fr: number, zeta: number, frf: Pick<Frf, 'freqs' | 'mag_db' | 'phase_deg' | 'coherence'> | null): Bode & { coherence: number[] | null; measured: boolean } {
  if (!frf) return { ...plantModel(fr, zeta, freqs), coherence: null, measured: false }
  const lo = frf.freqs[0]
  const hi = frf.freqs[frf.freqs.length - 1]
  // shortcut: nearest-bin lookup, no interpolation; fine while H1 bins are as fine as the PSD's (both ~0.2-1 Hz).
  // Outside the measured band there is no plant to draw (-1).
  const idx = freqs.map((f) => {
    if (!(f >= lo && f <= hi)) return -1
    let best = 0
    frf.freqs.forEach((g, j) => Math.abs(g - f) < Math.abs(frf.freqs[best] - f) && (best = j))
    return best
  })
  const pick = (v: number[]) => idx.map((j) => (j < 0 ? NaN : v[j]))
  return { db: pick(frf.mag_db), phase: unwrap(pick(frf.phase_deg)), coherence: pick(frf.coherence), measured: true }
}

/** x ranges where coherence is under `min`, to grey out. */
export function lowCoherenceBands(freqs: number[], coh: number[], min = 0.8) {
  const out: { from: number; to: number }[] = []
  coh.forEach((c, i) => {
    if (c >= min) return
    const last = out[out.length - 1]
    if (last && last.to === freqs[i - 1]) last.to = freqs[i]
    else out.push({ from: freqs[i], to: freqs[i] })
  })
  return out
}

export const shaperBode = (type: string, freq: number, zeta: number, freqs: number[]): Bode => shaperResponse(shaperDefs(type, freq, zeta), freqs)
