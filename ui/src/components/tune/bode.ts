// Combined plant x shaper Bode views and the shaper tuner's pure state (spec bode-spec-plan.md, stage C).
import { applyShaperCommand } from './shaketune'
import { maxAccel, remainingVibrations, shaperDefs, shaperResponse, shaperSmoothing } from './shaper-math'

export type Bode = { db: number[]; phase: number[] }

/** Measured plant H1c as stage B writes it in `data.frf` (delay already removed, stated in delay_s). */
export type Frf = { freqs: number[]; mag_db: number[]; phase_deg: number[]; coherence: number[]; delay_s: number | null; flipped?: boolean; warnings?: string[] }

/**
 * Printer check before the measured plant ships (spec, stage B gate). Until it passes on a Q2, the tuner uses only the
 * model plant even when a result carries `frf`.
 */
export const MEASURED_PLANT_GATE_PASSED = false

const unwrap = (p: number[]) => {
  for (let i = 1; i < p.length; i++) p[i] -= 360 * Math.round((p[i] - p[i - 1]) / 360)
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

export type TunerInput = { axis: string; type: string; freq: number; zeta: number; freqs: number[]; psd: number[]; scv?: number | null }

/** Clamped settings, the Apply command and the predicted stats for the tuner's current values. */
export function tunerState(i: TunerInput) {
  const lim = SHAPER_LIMITS[i.type.toLowerCase()]
  const freq = Math.min(TUNER_MAX_FREQ, Math.max(lim.minFreq, Math.round(i.freq * 5) / 5))
  const zeta = Math.min(lim.maxDamping, Math.max(0.01, i.zeta))
  return { freq, zeta, command: applyShaperCommand(i.axis, i.type, freq, zeta), ...predict(i.type, freq, zeta, i.freqs, i.psd, i.scv ?? 5) }
}

/** The plant on `freqs`: the measured H1c when given, else the model from fr and ζ. Coherence is null for the model. */
export function plantOn(freqs: number[], fr: number, zeta: number, frf: Frf | null): Bode & { coherence: number[] | null; measured: boolean } {
  if (!frf) return { ...plantModel(fr, zeta, freqs), coherence: null, measured: false }
  // shortcut: nearest-bin lookup, no interpolation; fine while H1 bins are as fine as the PSD's (both ~0.2-1 Hz).
  const idx = freqs.map((f) => {
    let best = 0
    frf.freqs.forEach((g, j) => Math.abs(g - f) < Math.abs(frf.freqs[best] - f) && (best = j))
    return best
  })
  return { db: idx.map((j) => frf.mag_db[j]), phase: unwrap(idx.map((j) => frf.phase_deg[j])), coherence: idx.map((j) => frf.coherence[j]), measured: true }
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
