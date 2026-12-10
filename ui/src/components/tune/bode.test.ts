import { describe, expect, it } from 'vitest'
import { combined, lowCoherenceBands, plantModel, plantOn, predict, shaperBode, tunerShaper, tunerState } from './bode'
import { applyShaperCommand, parseResult } from './shaketune'
import raw from './fixtures/shaketune/input_shaper.json'
import frf from './fixtures/shaketune/frf_simulated.json'

const F = [25, 50, 100]

describe('bode', () => {
  it('plantModel matches section 3', () => {
    const p = plantModel(50, 0.1, F)
    ;[2.465, 14.15, -8.974].forEach((v, i) => expect(p.db[i]).toBeCloseTo(v, 2))
    ;[-1.884, -78.69, -150.604].forEach((v, i) => expect(p.phase[i]).toBeCloseTo(v, 2))
  })
  it('combined ZV 50/0.1 matches section 3', () => {
    const c = combined(plantModel(50, 0.1, F), shaperBode('zv', 50, 0.1, F))
    ;[-0.473, -1.945, -8.975].forEach((v, i) => expect(c.db[i]).toBeCloseTo(v, 2))
    ;[-38.143, -76.25, -151.369].forEach((v, i) => expect(c.phase[i]).toBeCloseTo(v, 1))
  })
  it('predict reproduces the fixture shapers', () => {
    const r = parseResult(raw as never)
    if (r?.tool !== 'input_shaper') throw new Error('fixture')
    const d = r.data
    for (const s of d.shapers) {
      const p = predict(s.name, s.freq, d.zeta!, d.freqs, d.psd.sum, d.scv ?? 5)
      expect(p.smoothing).toBeCloseTo(s.smoothing, 3)
      expect(Math.abs(p.vibrations - s.vibrations)).toBeLessThan(Math.max(1e-3 * s.vibrations, 1e-3))
      if (s.maxAccel) expect(Math.abs(p.maxAccel - s.maxAccel) / s.maxAccel).toBeLessThan(1e-3)
    }
  })
  it('tunerState clamps and formats like applyShaperCommand', () => {
    const s = tunerState({ axis: 'x', type: 'EI', freq: 10, zeta: 0.9, freqs: F, psd: [1, 2, 1] })
    expect(s.freq).toBe(29)
    expect(s.zeta).toBe(0.4)
    expect(s.command).toBe(applyShaperCommand('x', 'EI', 29, 0.4))
    expect(s.command).toBe('VO_SHAKETUNE_APPLY AXIS=X SHAPER=ei FREQ=29 DAMPING=0.4')
    expect(tunerState({ axis: 'y', type: 'mzv', freq: 200, zeta: 0.1, freqs: F, psd: [1, 2, 1] }).freq).toBe(150)
  })
  it('measured plant from the simulated fixture, with coherence bands', () => {
    const p = plantOn(frf.freqs, 50, 0.1, frf)
    expect(p.measured).toBe(true)
    const b = lowCoherenceBands(frf.freqs, p.coherence!)
    expect(b.length).toBe(2)
    expect(b[0].from).toBe(frf.freqs[0])
  })

  it('draws the measured plant only inside its measured band', () => {
    const m = { freqs: [10, 11, 12], mag_db: [1, 2, 3], phase_deg: [-1, -2, -3], coherence: [1, 1, 1] }
    const p = plantOn([5, 10, 11.4, 12, 20], 50, 0.1, m)
    expect(p.db).toEqual([NaN, 1, 2, 3, NaN])
    expect(p.coherence).toEqual([NaN, 1, 1, 1, NaN])
  })

  it('opens the tuner only on a shaper it knows', () => {
    expect(tunerShaper(null)).toBe('mzv')
    expect(tunerShaper({ name: 'EI' })).toBe('ei')
    expect(tunerShaper({ name: 'smooth_zv' })).toBeNull()
  })
})
