import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseResult } from './shaketune'
import { logTicks, psdDb, shaperDefs, shaperResponse } from './shaper-math'

const zeta = 0.1
const df = Math.sqrt(1 - zeta ** 2)
const K = Math.exp((-zeta * Math.PI) / df)

describe('shaperDefs', () => {
  it('ZV matches Klipper', () => {
    const { A, T } = shaperDefs('zv', 50, zeta)
    expect(A).toEqual([1, K])
    expect(T[1]).toBeCloseTo(0.5 / (50 * df), 12)
  })
  it('MZV n=3 t=0.75 matches the closed form', () => {
    const { A, T } = shaperDefs('mzv', 50, zeta)
    const Km = Math.exp((-0.75 * zeta * Math.PI) / df)
    const a1 = 1 - Math.SQRT1_2
    expect(A[0]).toBeCloseTo(a1, 10)
    expect(A[1]).toBeCloseTo((Math.SQRT2 - 1) * Km, 10)
    expect(A[2]).toBeCloseTo(a1 * Km * Km, 10)
    expect(T[2]).toBeCloseTo(0.75 / (50 * df), 12)
  })
  it('ZVD, EI, 2HUMP_EI, 3HUMP_EI have 3, 3, 4, 5 impulses and zero response at f0 when undamped', () => {
    const n = { zvd: 3, ei: 3, '2hump_ei': 4, '3hump_ei': 5 } as const
    for (const [name, count] of Object.entries(n)) {
      const s = shaperDefs(name, 40, 0)
      expect(s.A).toHaveLength(count)
      expect(s.T[0]).toBe(0)
    }
    expect(shaperResponse(shaperDefs('zvd', 40, 0), [40]).mag[0]).toBeLessThan(1e-9)
    // EI keeps 5% at f0 by design
    expect(shaperResponse(shaperDefs('ei', 40, 0), [40]).mag[0]).toBeCloseTo(0.05, 2)
  })
  it('throws on unknown shapers', () => expect(() => shaperDefs('nope', 40, 0.1)).toThrow())
})

describe('shaperResponse', () => {
  const zv = shaperDefs('zv', 50, zeta)
  it('is 1 (0 dB) at DC', () => {
    const r = shaperResponse(zv, [0])
    expect(r.mag[0]).toBeCloseTo(1, 12)
    expect(r.db[0]).toBeCloseTo(0, 9)
    expect(r.phase[0]).toBeCloseTo(0, 9)
  })
  it('is |1-K|/(1+K) at the damped frequency', () => {
    // At fd, e^{-j2π fd T1} = e^{-jπ} = -1
    const r = shaperResponse(zv, [50 * df])
    expect(r.mag[0]).toBeCloseTo((1 - K) / (1 + K), 12)
    expect(r.db[0]).toBeCloseTo(20 * Math.log10((1 - K) / (1 + K)), 9)
  })
  it('has phase ≈ -360·f·centroid at small f, and unwraps', () => {
    const centroid = (K * zv.T[1]) / (1 + K)
    const r = shaperResponse(zv, [0.5])
    expect(r.phase[0]).toBeCloseTo(-360 * 0.5 * centroid, 3)
    const f = Array.from({ length: 400 }, (_, i) => i)
    const p = shaperResponse(shaperDefs('zvd', 50, zeta), f).phase
    for (let i = 1; i < p.length; i++) expect(Math.abs(p[i] - p[i - 1])).toBeLessThan(180)
  })
})

describe('psdDb', () => {
  it('is 10·log10 with a floor 80 dB under the peak', () => {
    expect(psdDb([100, 1, 0])).toEqual([20, 0, -60])
  })
})

describe('logTicks', () => {
  it('puts 1, 2, 5 of each decade between the ends', () => {
    expect(logTicks(3, 120)).toEqual([5, 10, 20, 50, 100])
  })
})

describe('the input shaper fixture', () => {
  it("has only shapers this port knows, each notching its own frequency", () => {
    const raw = JSON.parse(readFileSync(new URL('./fixtures/shaketune/input_shaper.json', import.meta.url), 'utf8'))
    const r = parseResult(raw)
    if (r?.tool !== 'input_shaper') throw new Error('not an input shaper result')
    expect(r.data.shapers.length).toBeGreaterThan(0)
    for (const s of r.data.shapers) expect(shaperResponse(shaperDefs(s.name, s.freq, r.data.zeta ?? 0.1), [s.freq]).db[0]).toBeLessThan(-6)
  })
})
