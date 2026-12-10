import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  applyShaperCommand,
  axesMapCommand,
  beltsCommand,
  compactAxesMap,
  holdCommand,
  imbalanceOf,
  interp,
  isValidAxesMap,
  parseResult,
  parseResultFilename,
  rowMax,
  resultEntries,
  resultTool,
  shakeTuneStatus,
  shaperCommand,
  sweepParams,
  staticCommand,
  transpose,
  vibrationsCommand,
  vibrationsSpeedCount,
} from './shaketune'

describe('commands', () => {
  it('builds each tool command with plain numbers', () => {
    expect(shaperCommand({ axis: 'all', freqStart: 5, freqEnd: 133.33, accelPerHz: 150, maxSmoothing: null })).toBe('AXES_SHAPER_CALIBRATION AXIS=ALL FREQ_START=5 FREQ_END=133.33 ACCEL_PER_HZ=150')
    expect(shaperCommand({ axis: 'y', freqStart: 5, freqEnd: 100, accelPerHz: null, maxSmoothing: 0.2 })).toBe('AXES_SHAPER_CALIBRATION AXIS=Y FREQ_START=5 FREQ_END=100 MAX_SMOOTHING=0.2')
    expect(beltsCommand({ freqStart: 5, freqEnd: 133.33, accelPerHz: 150 })).toBe('COMPARE_BELTS_RESPONSES FREQ_START=5 FREQ_END=133.33 ACCEL_PER_HZ=150')
  })

  it("leaves out the sweep values still at the printer's defaults, so Shake&Tune can fit the acceleration", () => {
    const defaults = { freqStart: 5, freqEnd: 135, accelPerHz: 150 }
    expect(shaperCommand({ axis: 'all', ...sweepParams(defaults, defaults), maxSmoothing: null })).toBe('AXES_SHAPER_CALIBRATION AXIS=ALL')
    expect(beltsCommand(sweepParams({ ...defaults, freqEnd: 100 }, defaults))).toBe('COMPARE_BELTS_RESPONSES FREQ_END=100')
    expect(beltsCommand(sweepParams({ freqStart: 10, freqEnd: 135, accelPerHz: 90 }, defaults))).toBe('COMPARE_BELTS_RESPONSES FREQ_START=10 ACCEL_PER_HZ=90')
    expect(vibrationsCommand({ size: 100, minSpeed: 2, maxSpeed: 200, speedIncrement: 2, accel: 3000.4, zHeight: 20 })).toBe('CREATE_VIBRATIONS_PROFILE SIZE=100 MIN_SPEED=2 MAX_SPEED=200 SPEED_INCREMENT=2 ACCEL=3000 Z_HEIGHT=20')
    expect(axesMapCommand({ speed: 80, accel: 1500, zHeight: 20 })).toBe('AXES_MAP_CALIBRATION SPEED=80 ACCEL=1500 Z_HEIGHT=20')
    expect(staticCommand({ axis: 'a', frequency: 25.5, duration: 30, accelPerHz: null })).toBe('EXCITATE_AXIS_AT_FREQ AXIS=A FREQUENCY=25.5 DURATION=30')
  })

  it('applies a shaper with its frequency to a tenth and the damping ratio', () => {
    expect(applyShaperCommand('x', 'MZV', 54.2345, 0.0712)).toBe('VO_SHAKETUNE_APPLY AXIS=X SHAPER=mzv FREQ=54.2 DAMPING=0.071')
    expect(applyShaperCommand('y', 'ei', 41, null)).toBe('VO_SHAKETUNE_APPLY AXIS=Y SHAPER=ei FREQ=41')
  })

  it('counts the vibrations profile speeds as the module does', () => {
    expect(vibrationsSpeedCount({ minSpeed: 2, maxSpeed: 200, speedIncrement: 2 })).toBe(100)
    expect(vibrationsSpeedCount({ minSpeed: 200, maxSpeed: 100, speedIncrement: 2 })).toBe(0)
  })
})

describe('hold', () => {
  it('starts a lease-held frequency with plain numbers', () => {
    expect(holdCommand('x', 42.25)).toBe('VO_SHAKETUNE_HOLD AXIS=X FREQUENCY=42.3 LEASE=1')
    expect(holdCommand('y', 5)).toBe('VO_SHAKETUNE_HOLD AXIS=Y FREQUENCY=5 LEASE=1')
  })
})

describe('belt imbalance', () => {
  it('reads the analysis’s imbalance, and the earlier shape', () => {
    expect(imbalanceOf({ state: 'found', stronger: 'B', ratio: 1.42, from_hz: 115, to_hz: 145, lowers_health: true })).toEqual({ belt: 'B', ratio: 1.42, from: 115, to: 145, lowersHealth: true })
    expect(imbalanceOf({ state: 'found', stronger: 'A (axis 1,-1)', ratio: 1.1, from_hz: 60, to_hz: 95, lowers_health: false })).toEqual({ belt: 'A', ratio: 1.1, from: 60, to: 95, lowersHealth: false })
    expect(imbalanceOf({ belt: 'B', ratio: 1.42, range: [115, 145] })).toEqual({ belt: 'B', ratio: 1.42, from: 115, to: 145, lowersHealth: true })
    expect(imbalanceOf({ state: 'none_found', stronger: null })).toBeNull()
    expect(imbalanceOf({ state: 'unavailable' })).toBeNull()
    expect(imbalanceOf(null)).toBeNull()
  })

  it('comes with a belts result, with its band', () => {
    const r = parseResult({ format: 'vo-shaketune-result', tool: 'belts', data: { imbalance: { state: 'found', stronger: 'B', ratio: 1.4, from_hz: 115, to_hz: 145, lowers_health: true }, band: [10, 110] } })
    if (r?.tool !== 'belts') throw new Error('not belts')
    expect(r.data.imbalance).toEqual({ belt: 'B', ratio: 1.4, from: 115, to: 145, lowersHealth: true })
    expect(r.data.band).toEqual([10, 110])
  })

  it('reads the axes map’s state', () => {
    const r = parseResult({ format: 'vo-shaketune-result', tool: 'axes_map', data: { map_state: 'no_motion', formatted_direction_vector: 'no motion seen', z_from_gravity: false, mirrored: true } })
    if (r?.tool !== 'axes_map') throw new Error('not axes_map')
    expect(r.data).toMatchObject({ mapState: 'no_motion', mirrored: true, zFromGravity: false })
    const old = parseResult({ format: 'vo-shaketune-result', tool: 'axes_map', data: { formatted_direction_vector: 'y, z, -x' } })
    if (old?.tool !== 'axes_map') throw new Error('not axes_map')
    expect(old.data.mapState).toBeNull()
  })
})

describe('status', () => {
  it('reads vo_shaketune', () => {
    expect(shakeTuneStatus({ active: true, tool: 'belts', phase: 'analyzing', message: 'Belts comparison analysis', last_result: 'vo_shaketune/belts/20261206-213000.json', last_error: '' })).toEqual({
      active: true,
      tool: 'belts',
      phase: 'analyzing',
      measurement: '',
      step: 0,
      steps: 0,
      hold: null,
      live: false,
      message: 'Belts comparison analysis',
      lastResult: 'vo_shaketune/belts/20261206-213000.json',
      lastError: null,
    })
    expect(shakeTuneStatus(undefined)).toEqual({ active: false, tool: null, phase: null, measurement: '', step: 0, steps: 0, hold: null, live: false, message: '', lastResult: null, lastError: null })
    expect(shakeTuneStatus({ tool: 'nope', phase: 'other' }).tool).toBeNull()
  })

  it('reads the running measurement, the step and the hold', () => {
    const s = shakeTuneStatus({ active: true, tool: 'vibrations', stage: 'moving', phase: 'vib_an45_00sp12_50', step: 3, steps: 40, hold: null, live: true })
    expect(s).toMatchObject({ phase: 'moving', measurement: 'vib_an45_00sp12_50', step: 3, steps: 40, live: true })
    expect(shakeTuneStatus({ active: true, tool: 'belts', stage: 'analyzing', phase: '' })).toMatchObject({ phase: 'analyzing', measurement: '' })
    expect(shakeTuneStatus({ active: true, tool: 'input_shaper', phase: 'moving' })).toMatchObject({ phase: 'moving', measurement: '' })
    expect(shakeTuneStatus({ active: false, hold: { axis: 'X', freq: 42.5, remaining: 80 } }).hold).toEqual({ axis: 'x', freq: 42.5, remaining: 80 })
    expect(shakeTuneStatus({ hold: { axis: 'z', freq: 42.5 } }).hold).toBeNull()
    expect(shakeTuneStatus({ step: -1, steps: 'x' })).toMatchObject({ step: 0, steps: 0 })
  })

  it('finds a result path’s tool', () => {
    expect(resultTool('vo_shaketune/input_shaper/20261206-213000-X.json')).toBe('input_shaper')
    expect(resultTool('vo_bed_soak/x.jsonl')).toBeNull()
  })
})

describe('result files', () => {
  it('reads a file name’s time and label', () => {
    const { time, label } = parseResultFilename('20261206-213005-X.json')
    expect(new Date(time!).getHours()).toBe(21)
    expect(new Date(time!).getSeconds()).toBe(5)
    expect(label).toBe('X')
    expect(parseResultFilename('20261206_213005.json').label).toBeNull()
    expect(parseResultFilename('notes.txt')).toEqual({ time: null, label: null })
  })

  it('lists results newest first, leaving other files out', () => {
    const list = resultEntries('input_shaper', [
      { filename: '20261205-100000-X.json', modified: 1 },
      { filename: '20261206-100000-Y.json', modified: 2 },
      { filename: '20261206-100000-X.json', modified: 2 },
      { filename: '20261206-100000.vost', modified: 3 },
      { filename: '.tmp.json', modified: 3 },
    ])
    expect(list.map((e) => e.filename)).toEqual(['20261206-100000-Y.json', '20261206-100000-X.json', '20261205-100000-X.json'])
    expect(list[0].path).toBe('vo_shaketune/input_shaper/20261206-100000-Y.json')
  })
})

describe('helpers', () => {
  it('interpolates as np.interp, clamped at both ends', () => {
    expect(interp([0, 1.5, 5], [1, 2, 3], [10, 20, 30])).toEqual([10, 15, 30])
  })
  it('transposes', () => {
    expect(transpose([[1, 2, 3], [4, 5, 6]])).toEqual([[1, 4], [2, 5], [3, 6]])
  })
  it('checks axes maps', () => {
    expect(isValidAxesMap('y, z, -x')).toBe(true)
    expect(isValidAxesMap('x, x, z')).toBe(false)
    expect(isValidAxesMap('unable to determine correctly!')).toBe(false)
    expect(compactAxesMap('Y, z, -X')).toBe('y,z,-x')
  })
})

const envelope = (tool: string, data: unknown, params: Record<string, unknown> = {}) => ({
  format: 'vo-shaketune-result',
  version: 1,
  tool,
  name: '20261206-213000',
  created: '2026-12-06T21:30:00',
  params,
  summary: ['line 1'],
  warnings: [],
  data,
})

describe('parseResult', () => {
  it('refuses what isn’t a result', () => {
    expect(parseResult(null)).toBeNull()
    expect(parseResult({ format: 'something-else', tool: 'belts' })).toBeNull()
    expect(parseResult({ tool: 'nope' })).toBeNull()
  })

  it('reads an input shaper result', () => {
    const r = parseResult(
      envelope(
        'input_shaper',
        {
          calibration_data: { freq_bins: [0, 10, 20, 30], psd_sum: [1, 5, 2, 1], psd_x: [1, 4, 1, 1], psd_y: [0, 1, 1, 0], psd_z: [0, 0, 0, 0] },
          shapers: [
            { name: 'zv', freq: 50, vals: [1, 0.9, 0.5, 0.1], vibrs: 0.1, smoothing: 0.04, score: 1, max_accel: 14000 },
            { name: 'mzv', freq: 48.4, vals: [1, 0.8, 0.3, 0.05], vibrs: 0.012, smoothing: 0.067, score: 1, max_accel: 9400 },
            { name: 'ei', freq: 60, vals: [1, 0.8, 0.3, 0.05], vibrs: 0.016, smoothing: 0.07, score: 1, max_accel: 8900 },
          ],
          shaper_table_data: {
            shapers: [
              { type: 'ZV', frequency: 50, vibrations: 0.1, smoothing: 0.04, max_accel: 14000, vals: [1, 0.9, 0.5, 0.1] },
              { type: 'MZV', frequency: 48.4, vibrations: 0.012, smoothing: 0.067, max_accel: 9400, vals: [1, 0.8, 0.3, 0.05] },
              { type: 'EI', frequency: 60, vibrations: 0.016, smoothing: 0.07, max_accel: 8900, vals: [1, 0.8, 0.3, 0.05] },
            ],
            recommendations: ['    -> For performance: ZV @ 50.0 Hz', '    -> For low vibrations: MZV @ 48.4 Hz'],
            damping_ratio: 0.07,
          },
          shaper_choices: ['MZV', 'ZV'],
          peaks: [1],
          peaks_freqs: [10],
          peaks_threshold: [0.25, 0.6],
          fr: 10,
          zeta: 0.071,
          t: [0, 1],
          bins: [0, 10, 20],
          pdata: [
            [1, 2],
            [3, 4],
            [5, 6],
          ],
          max_freq: 200,
          scv: 5,
          max_smoothing: null,
        },
        { axis: 'x' },
      ),
    )
    expect(r?.tool).toBe('input_shaper')
    if (r?.tool !== 'input_shaper') return
    const d = r.data
    expect(d.axis).toBe('x')
    expect(d.freqs).toEqual([0, 10, 20, 30])
    expect(d.shapers.map((s) => s.name)).toEqual(['zv', 'mzv', 'ei'])
    expect(d.lowVibration?.name).toBe('mzv')
    expect(d.performance?.name).toBe('zv')
    expect(d.recommendations).toEqual(['For performance: ZV @ 50.0 Hz', 'For low vibrations: MZV @ 48.4 Hz'])
    expect(d.peaks).toEqual([{ freq: 10, psd: 5 }])
    expect(d.peaksThreshold).toEqual([0.25, 0.6])
    expect(d.zeta).toBe(0.071)
    expect(d.spectrogram?.pdata.length).toBe(3)
    expect(r.summary).toEqual(['line 1'])
  })

  it('takes Klipper’s shapers onto the spectrum’s frequencies without the table', () => {
    const r = parseResult(
      envelope('input_shaper', {
        calibration_data: { freq_bins: [0, 10, 20], psd_sum: [1, 2, 1] },
        shapers: [{ name: 'mzv', freq: 40, vals: [1, 0], freq_bins: [0, 20], vibrs: 0.01, smoothing: 0.05, max_accel: 9000 }],
        shaper_choices: ['MZV'],
      }),
    )
    if (r?.tool !== 'input_shaper') throw new Error('not input shaper')
    expect(r.data.shapers[0].vals).toEqual([1, 0.5, 0])
    expect(r.data.lowVibration?.name).toBe('mzv')
    expect(r.data.performance).toBeNull()
    expect(r.data.spectrogram).toBeNull()
  })

  it('reads the measured response when the result has one, and null without', () => {
    const frf = {
      freqs: [10, 20], mag_db: [0.1, 0.4], phase_deg: [-1, -3], se_db: [0.05, 0.06], se_deg: [0.5, 0.6],
      coherence: [0.99, 0.98], m: [8, 8], distortion_db: [0.2, null], delay_s: 0.0025, delay_steps: [[20.5, 0.0005]],
      flipped: false, warnings: [{ code: 'delay_out_of_range', ms: 12.5 }, 'not a warning'],
    }
    const r = parseResult(envelope('input_shaper', { calibration_data: { freq_bins: [0, 10], psd_sum: [1, 2] }, frf }))
    if (r?.tool !== 'input_shaper') throw new Error('not input shaper')
    expect(r.data.frf).toEqual({ ...frf, distortion_db: [0.2, NaN], warnings: [{ code: 'delay_out_of_range', ms: 12.5 }] })
    const none = parseResult(envelope('input_shaper', { calibration_data: { freq_bins: [0, 10], psd_sum: [1, 2] } }))
    if (none?.tool !== 'input_shaper') throw new Error('not input shaper')
    expect(none.data.frf).toBeNull()
  })

  it('reads a belts result, with n/a similarity', () => {
    const r = parseResult(
      envelope('belts', {
        signal1: { freqs: [0, 10, 20, 30], psd: [1, 8, 2, 6], peaks: [1, 3], paired_peaks: [[[1, 10, 8], [1, 10.5, 7]]], unpaired_peaks: [3] },
        signal2: { freqs: [0, 10, 20, 30], psd: [1, 7, 2, 1], peaks: [1], paired_peaks: [[[1, 10, 8], [1, 10.5, 7]]], unpaired_peaks: [] },
        signal1_belt: 'A',
        signal2_belt: 'B',
        kinematics: 'corexy',
        similarity_factor: null,
        mhi: 'Excellent mechanical health',
        max_freq: 200,
      }),
    )
    if (r?.tool !== 'belts') throw new Error('not belts')
    expect(r.data.paired).toEqual([{ label: '1', a: { freq: 10, psd: 8 }, b: { freq: 10.5, psd: 7 }, freqOffset: null, ampOffset: null }])
    expect(r.data.unpaired1).toEqual([{ freq: 30, psd: 6 }])
    expect(r.data.unpaired2).toEqual([])
    expect(r.data.similarity).toBeNull()
    expect(r.data.mhi).toBe('Excellent mechanical health')
    expect(r.data.signal1.peaks.map((p) => p.freq)).toEqual([10, 30])
  })

  it('reads a vibrations result, with angle energy as pairs and a transposed map', () => {
    const r = parseResult(
      envelope(
        'vibrations',
        {
          all_speeds: [2, 4, 6],
          all_angles: [0, 90],
          all_angles_energy: [
            [0, 0.5],
            [90, 0.8],
          ],
          spectrogram_data: [
            [1, 2],
            [3, 4],
            [5, 6],
          ],
          sp_min_energy: [1, 1, 1],
          sp_max_energy: [2, 3, 2],
          sp_variance_energy: [0.1, 0.2, 0.1],
          vibration_metric: [1, 5, 2],
          vibration_peaks: [1],
          good_speeds: [[0, 0, 12.5], [2, 2, 30]],
          good_angles: null,
          symmetry_factor: 93.2,
          main_angles: [45, 135],
          target_freqs: [0, 10],
          global_motor_profile: [1, 2],
          motor_profiles: [[45, [1, 2]], [135, [2, 1]]],
          motor_fr: 10,
          motor_zeta: null,
          motors: [{ name: 'stepper_x', config: { microsteps: 16 }, registers: {} }],
          motors_config_differences: null,
          kinematics: 'corexy',
          accel: 3000,
          max_freq: 1000,
        },
        { motors: [] },
      ),
    )
    if (r?.tool !== 'vibrations') throw new Error('not vibrations')
    const d = r.data
    expect(d.map).toEqual([
      [1, 3, 5],
      [2, 4, 6],
    ])
    expect(d.angleEnergy).toEqual([0.5, 0.8])
    expect(d.peakSpeeds).toEqual([4])
    expect(d.goodSpeeds).toEqual([
      [2, 2, 12.5],
      [6, 6, 30],
    ])
    expect(d.goodAngles).toEqual([])
    expect(d.motorProfiles).toEqual([
      { angle: 45, values: [1, 2] },
      { angle: 135, values: [2, 1] },
    ])
    expect(d.motorZeta).toBeNull()
    expect(d.motors[0].name).toBe('stepper_x')
  })

  it('reads an axes map result', () => {
    const r = parseResult(
      envelope(
        'axes_map',
        {
          acceleration_data: [[[0, 0.1], [[1, 2], [3, 4], [5, 6]]]],
          gravity: 9810,
          noise_level: 120,
          quality_status: { status: 'ok', messages: ['Detection quality: GOOD'] },
          direction_vectors: [
            [0, 1, 0],
            [0, 0, 1],
            [-1, 0, 0],
          ],
          angle_errors: [1.2, 2.5, 0],
          confidences: [0.9, 0.8, 0],
          extrapolated_axis: 2,
          euler_angles: [1, 2, 3],
          formatted_direction_vector: 'y, z, -x',
        },
        { current_axes_map: 'y,z,-x' },
      ),
    )
    if (r?.tool !== 'axes_map') throw new Error('not axes map')
    const d = r.data
    expect(d.axesMap).toBe('y, z, -x')
    expect(d.current).toBe('y,z,-x')
    expect(d.axes[2]).toEqual({ name: 'Z', direction: [-1, 0, 0], angleError: 0, confidence: 0, extrapolated: true })
    expect(d.traces).toEqual([{ t: [0, 0.1], x: [1, 2], y: [3, 4], z: [5, 6] }])
    expect(d.quality?.status).toBe('ok')
  })

  it('reads a static frequency result and survives missing data', () => {
    const r = parseResult(envelope('static_freq', { freq: 25, duration: 30, accel_per_hz: 150, t: [0, 1], bins: [0, 10], pdata: [[1, 2], [3, 4]], max_freq: 200 }))
    if (r?.tool !== 'static_freq') throw new Error('not static')
    expect(r.data.freq).toBe(25)
    // Upstream's names are swapped: t holds the frequencies, bins the times
    expect(r.data.spectrogram?.freqs).toEqual([0, 1])
    expect(r.data.spectrogram?.times).toEqual([0, 10])
    const empty = parseResult({ tool: 'static_freq' })
    if (empty?.tool !== 'static_freq') throw new Error('not static')
    expect(empty.data.spectrogram).toBeNull()
    expect(empty.summary).toEqual([])
    // A tool taken from the folder when the file doesn't say
    expect(parseResult({ data: {} }, 'belts')?.tool).toBe('belts')
  })
})

// Results the Rust analyzer wrote from synthetic captures (rust/vo-services/src/shaketune/README.md), so a field the
// UI reads under the wrong name fails here rather than drawing an empty chart. axes_map's velocity_data, which the UI
// doesn't draw, is left out.
const real = (tool: string) => parseResult(JSON.parse(readFileSync(new URL(`./fixtures/shaketune/${tool}.json`, import.meta.url), 'utf8')))
const filled = (a: number[]) => a.length > 0 && a.some((v) => Number.isFinite(v) && v !== 0)

describe('real analyzer results', () => {
  it('input shaper: spectra, shaper responses, recommendations, peaks, damping, spectrogram', () => {
    const r = real('input_shaper')
    if (r?.tool !== 'input_shaper') throw new Error('not input shaper')
    const d = r.data
    expect(d.axis).toBe('x')
    expect(filled(d.freqs)).toBe(true)
    for (const s of [d.psd.sum, d.psd.x, d.psd.y, d.psd.z]) expect(s.length).toBe(d.freqs.length)
    expect(filled(d.psd.sum)).toBe(true)
    expect(d.shapers.length).toBe(5)
    for (const s of d.shapers) {
      expect(s.vals.length).toBe(d.freqs.length)
      expect(Number.isFinite(s.freq) && Number.isFinite(s.vibrations) && Number.isFinite(s.smoothing)).toBe(true)
      expect(s.maxAccel).toBeGreaterThan(0)
    }
    expect(d.performance).toMatchObject({ name: 'ei', freq: 60.2 })
    expect(d.lowVibration?.name).toBe('mzv')
    expect(d.lowVibration?.vals.length).toBe(d.freqs.length)
    expect(d.peaks.length).toBeGreaterThan(0)
    expect(d.peaks.every((p) => Number.isFinite(p.freq) && p.psd > 0)).toBe(true)
    expect(d.peaksThreshold).not.toBeNull()
    expect(d.zeta).toBeGreaterThan(0)
    expect(d.fr).toBeGreaterThan(0)
    const sp = d.spectrogram!
    expect(sp.pdata.length).toBe(sp.freqs.length)
    expect(sp.pdata[0].length).toBe(sp.times.length)
    expect(Math.max(...sp.freqs)).toBeLessThanOrEqual(200)
    expect(filled(sp.pdata.flat())).toBe(true)
    expect(r.summary.length).toBeGreaterThan(0)
  })

  it('belts: both spectra, paired peaks with the offset table, similarity, MHI', () => {
    const r = real('belts')
    if (r?.tool !== 'belts') throw new Error('not belts')
    const d = r.data
    expect(filled(d.freqs)).toBe(true)
    expect(d.signal1.psd.length).toBe(d.freqs.length)
    expect(d.signal2.psd.length).toBe(d.freqs.length)
    expect(filled(d.signal1.psd) && filled(d.signal2.psd)).toBe(true)
    expect([d.signal1.belt, d.signal2.belt]).toEqual(['A', 'B'])
    expect(d.paired.length).toBeGreaterThan(0)
    expect(d.paired[0].label).toBe('α')
    expect(d.paired[0].freqOffset).toBeGreaterThan(0)
    expect(d.paired[0].ampOffset).not.toBeNull()
    expect(d.unpaired2.length).toBe(1)
    expect(d.similarity).toBeGreaterThan(0)
    expect(d.mhi).toBeTruthy()
  })

  it('vibrations: map on its pooled axes, angle and speed energy, peaks, motors', () => {
    const r = real('vibrations')
    if (r?.tool !== 'vibrations') throw new Error('not vibrations')
    const d = r.data
    expect(d.map.length).toBe(d.mapAngles.length)
    expect(d.map[0].length).toBe(d.mapSpeeds.length)
    expect(filled(d.map.flat())).toBe(true)
    expect(d.angleEnergy.length).toBe(d.angles.length)
    expect(filled(d.angleEnergy)).toBe(true)
    for (const s of [d.speedEnergy.min, d.speedEnergy.max, d.speedEnergy.variance, d.speedEnergy.metric]) {
      expect(s.length).toBe(d.speeds.length)
      expect(filled(s)).toBe(true)
    }
    expect(d.peakSpeeds.length).toBeGreaterThan(0)
    expect(d.goodSpeeds.length).toBeGreaterThan(0)
    expect(d.goodAngles.length).toBeGreaterThan(0)
    expect(d.motorFreqs.length).toBe(d.globalMotorProfile.length)
    expect(filled(d.globalMotorProfile)).toBe(true)
    expect(d.motorProfiles.map((m) => m.angle)).toEqual([45, 135])
    expect(d.motorProfiles.every((m) => m.values.length === d.motorFreqs.length)).toBe(true)
    expect(d.motorFr).toBeGreaterThan(0)
    expect(d.symmetry).toBeGreaterThan(0)
    expect(d.motors.map((m) => m.name)).toEqual(['stepper_x', 'stepper_y'])
    expect(d.motorsDifferences).toBe('run_current: 1')
  })

  it('axes map: detected and current axes_map, each axis, acceleration traces', () => {
    const r = real('axes_map')
    if (r?.tool !== 'axes_map') throw new Error('not axes map')
    const d = r.data
    expect(isValidAxesMap(d.axesMap)).toBe(true)
    expect(d.current).toBe('y, z, -x')
    expect(d.axes.every((a) => a.direction && a.angleError != null && a.confidence != null)).toBe(true)
    expect(d.gravity).toBeGreaterThan(0)
    expect(d.quality?.status).toBe('ok')
    expect(d.traces.length).toBe(3)
    for (const tr of d.traces) {
      expect(tr.t.length).toBeGreaterThan(0)
      for (const c of [tr.x, tr.y, tr.z]) expect(c.length).toBe(tr.t.length)
      expect(filled(tr.x) || filled(tr.y) || filled(tr.z)).toBe(true)
    }
  })

  it('static frequency: settings and spectrogram', () => {
    const r = real('static_freq')
    if (r?.tool !== 'static_freq') throw new Error('not static')
    const d = r.data
    expect(d.freq).toBe(37)
    expect(d.duration).toBe(5)
    const sp = d.spectrogram!
    expect(sp.pdata.length).toBe(sp.freqs.length)
    expect(sp.pdata[0].length).toBe(sp.times.length)
    expect(filled(rowMax(sp.pdata))).toBe(true)
  })
})
