import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseResult } from './shaketune'
import { estimateShaper, logTicks, maxAccel, psdDb, remainingVibrations, shaperDefs, shaperResponse, shaperSmoothing } from './shaper-math'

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
  // Expected values from the vendored klipper/klippy/extras/shaper_defs.py (init_shaper), printed to 10 digits.
  it.each([
    ['zvd', 50, 0.1, [1.0, 1.458495229, 0.5318020829], [0.0, 0.01005037815, 0.02010075631]],
    ['ei', 50, 0.1, [0.35488138, 0.45299809, 0.19212053], [0.0, 0.01014480297, 0.02010075631]],
    ['2hump_ei', 50, 0.1, [0.2586675, 0.3601195, 0.27290311, 0.10882055], [0.0, 0.010318112, 0.020164124, 0.029778526]],
    ['3hump_ei', 50, 0.1, [0.2208542, 0.2772112, 0.25969944, 0.167055, 0.0751792], [0.0, 0.010810038, 0.02056102, 0.03011798, 0.039658542]],
    ['zvd', 80, 0.05, [1.0, 1.708935786, 0.7301153802], [0.0, 0.006257827179, 0.01251565436]],
    ['ei', 80, 0.05, [0.30688432, 0.4674588225, 0.2256568575], [0.0, 0.006284063109, 0.01251565436]],
    ['2hump_ei', 80, 0.05, [0.2044000625, 0.3554155625, 0.3084572013, 0.1322375688], [0.0, 0.006330608438, 0.01254669563, 0.01867593984]],
    ['3hump_ei', 80, 0.05, [0.159114525, 0.261722275, 0.28520218, 0.2020128125, 0.09194755], [0.0, 0.006429124688, 0.01263009219, 0.01876184062, 0.02484623078]],
    ['mzv', 25, 0.1, [0.2928932188, 0.3268741504, 0.1823987435], [0.0, 0.01507556723, 0.03015113446]],
  ])('%s at %d Hz, zeta %s matches Klipper', (name, f, z, A, T) => {
    const s = shaperDefs(name, f, z)
    expect(s.A).toHaveLength(A.length)
    s.A.forEach((a, i) => expect(a).toBeCloseTo(A[i], 8))
    s.T.forEach((t, i) => expect(t).toBeCloseTo(T[i], 10))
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
  // |H|, dB and phase (deg) at 25, 50 and 100 Hz for f0 = 50 Hz, zeta = 0.1, from the vendored shaper_defs.py.
  const table: Record<string, [number, number, number][]> = {
    zv: [[0.71302, -2.938, -36.258], [0.156767, -16.095, 2.44], [0.999878, -0.001, -0.765]],
    mzv: [[0.643747, -3.826, -56.41], [0.097629, -20.208, -35.996], [0.443476, -7.063, 70.549]],
    zvd: [[0.508398, -5.876, -72.517], [0.024576, -32.19, 4.88], [0.999756, -0.002, -1.53]],
    ei: [[0.474981, -6.466, -71.275], [0.095487, -20.401, 8.747], [0.999165, -0.007, -3.059]],
    '2hump_ei': [[0.246385, -12.168, -98.378], [0.065865, -23.627, 12.532], [0.993928, -0.053, -4.874]],
    '3hump_ei': [[0.081221, -21.807, -86.363], [0.12227, -18.254, 18.349], [0.972189, -0.245, -13.146]],
  }
  it.each(Object.entries(table))('%s matches Klipper at 25, 50 and 100 Hz', (name, rows) => {
    // Each frequency alone, so the phase is the principal value the table gives.
    rows.forEach(([mag, db, deg], i) => {
      const r = shaperResponse(shaperDefs(name, 50, zeta), [[25, 50, 100][i]])
      expect(Math.abs(r.mag[0] - mag)).toBeLessThan(1e-5)
      expect(Math.abs(r.db[0] - db)).toBeLessThan(1.001e-3)
      expect(Math.abs(r.phase[0] - deg)).toBeLessThan(1.001e-3)
    })
  })
  it('has no phase at an exact zero, and unwraps around it', () => {
    const r = shaperResponse(shaperDefs('zvd', 50, 0), [40, 50, 60])
    expect(r.mag[1]).toBeLessThan(1e-6)
    expect(r.phase[1]).toBeNaN()
    expect(Number.isFinite(r.phase[0]) && Number.isFinite(r.phase[2])).toBe(true)
    expect(Math.abs(r.phase[2] - r.phase[0])).toBeLessThan(360)
  })
})

// Expected values from the vendored klipper/klippy/extras/shaper_calibrate.py.
describe("Klipper's shaper estimates", () => {
  it('estimateShaper matches _estimate_shaper', () => {
    const v = estimateShaper(shaperDefs('zv', 74.6, 0.091), 0.1, [10, 40, 74.6, 150])
    ;[0.9551414214212718, 0.6084091397252792, 0.012056198818162497, 0.7315969489287211].forEach((e, i) => expect(v[i]).toBeCloseTo(e, 10))
  })
  it('remainingVibrations matches _estimate_remaining_vibrations', () => {
    const r = remainingVibrations(shaperDefs('mzv', 45, 0.1), 0.1, [30, 40, 50, 60, 70], [1, 10, 100, 30, 1])
    expect(r.vibrations).toBeCloseTo(0.016613707212657872, 10)
    ;[0.35014555, 0.09719941, 0.07076713, 0.12439789, 0.07137706].forEach((e, i) => expect(r.vals[i]).toBeCloseTo(e, 7))
  })
  it.each([
    ['zv', 74.6, 0.03406373765791905, 21632.902623301627],
    ['ei', 60.2, 0.09097601760155674, 6595.144696566403],
  ])('%s smoothing and max_accel match _get_shaper_smoothing and find_shaper_max_accel', (name, f, sm, acc) => {
    const s = shaperDefs(name, f, 0.091)
    expect(shaperSmoothing(s)).toBeCloseTo(sm, 12)
    expect(maxAccel(s)).toBeCloseTo(acc, 4)
  })
})

describe('psdDb', () => {
  it('is 10·log10 relative to the peak, floored 60 dB under it', () => {
    expect(psdDb([100, 1, 0])).toEqual([0, -20, -60])
    expect(psdDb([0.5], 1)[0]).toBeCloseTo(-3.0103, 4)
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
    const zv = r.data.shapers.find((s) => s.name === 'zv')!
    // The fixture prints freq and zeta rounded, so this agrees to its printed digits only.
    expect(shaperSmoothing(shaperDefs('zv', zv.freq, r.data.zeta ?? 0.1))).toBeCloseTo(0.034067, 4)
    expect(Math.abs(maxAccel(shaperDefs('zv', zv.freq, r.data.zeta ?? 0.1)) / 21634 - 1)).toBeLessThan(1e-3)
    for (const s of r.data.shapers) expect(shaperResponse(shaperDefs(s.name, s.freq, r.data.zeta ?? 0.1), [s.freq]).db[0]).toBeLessThan(-6)
  })
})
