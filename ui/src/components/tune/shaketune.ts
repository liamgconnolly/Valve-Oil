// Valve Oil's Shake&Tune (vo_shaketune): its commands, its status, and its result files read into what the
// Calibrate tab's Shake&Tune card draws.
//
// Each result is a JSON file in the config root's vo_shaketune/<tool>/ folder, written by `vo-services shaketune
// analyze`: an envelope (tool, name, created, params, summary, warnings) and `data`, upstream Shake&Tune's
// get_plot_data() for the tool with numpy arrays as arrays, tuples as arrays, and a dict keyed by numbers as
// [key, value] pairs (openspec/changes/archive/2026-12-06-add-shaketune/design.md, rust/vo-services/src/shaketune/README.md).
// Everything here reads missing or misshapen fields as absent, so a field named differently costs a chart, not the card.
import { gcode } from '../control/gcode'

export const SHAKETUNE_ROOT = 'config'
export const SHAKETUNE_FOLDER = 'vo_shaketune'

export type ShakeTuneTool = 'input_shaper' | 'belts' | 'vibrations' | 'axes_map' | 'static_freq'

export const SHAKETUNE_TOOLS: readonly ShakeTuneTool[] = ['input_shaper', 'belts', 'vibrations', 'axes_map', 'static_freq']

/** Upstream's command for each tool, which Valve Oil keeps. */
export const SHAKETUNE_COMMANDS: Record<ShakeTuneTool, string> = {
  input_shaper: 'AXES_SHAPER_CALIBRATION',
  belts: 'COMPARE_BELTS_RESPONSES',
  vibrations: 'CREATE_VIBRATIONS_PROFILE',
  axes_map: 'AXES_MAP_CALIBRATION',
  static_freq: 'EXCITATE_AXIS_AT_FREQ',
}

export const isShakeTuneTool = (v: unknown): v is ShakeTuneTool => typeof v === 'string' && (SHAKETUNE_TOOLS as readonly string[]).includes(v)

/** A tool's results folder, relative to the config root. */
export const shakeTuneFolder = (tool: ShakeTuneTool) => `${SHAKETUNE_FOLDER}/${tool}`

// ---------------------------------------------------------------- status

export type ShakeTuneHold = { axis: 'x' | 'y'; freq: number; remaining: number | null }

export type ShakeTuneStatus = {
  active: boolean
  tool: ShakeTuneTool | null
  phase: 'moving' | 'analyzing' | null
  /** The running measurement, such as `X`, `B`, `vib_an45_00sp12_50` or `axesmap_Z`; '' when none. */
  measurement: string
  /** The stepped tools' step, from 1, and their step count; 0 when not stepped. */
  step: number
  steps: number
  /** A frequency held by VO_SHAKETUNE_HOLD. */
  hold: ShakeTuneHold | null
  /** Whether the live stream is leased. */
  live: boolean
  message: string
  /** Relative to the config root, such as vo_shaketune/belts/20261206-213000.json */
  lastResult: string | null
  lastError: string | null
}

const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0)

function holdOf(v: unknown): ShakeTuneHold | null {
  if (!v || typeof v !== 'object') return null
  const h = v as Record<string, unknown>
  const axis = typeof h.axis === 'string' ? h.axis.toLowerCase() : ''
  const freq = typeof h.freq === 'number' && Number.isFinite(h.freq) ? h.freq : null
  if ((axis !== 'x' && axis !== 'y') || freq == null) return null
  return { axis, freq, remaining: typeof h.remaining === 'number' && Number.isFinite(h.remaining) ? h.remaining : null }
}

/**
 * vo_shaketune's status. `stage` is `moving` or `analyzing` while a tool runs; `phase` is the running measurement
 * (`hold_x` or `hold_y` for a hold). Before the live view's change, `phase` held the stage, so that's taken too.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function shakeTuneStatus(raw: Record<string, any> | undefined): ShakeTuneStatus {
  const active = !!raw?.active
  const phase = typeof raw?.phase === 'string' ? raw.phase : ''
  const stage = typeof raw?.stage === 'string' ? raw.stage : phase === 'moving' || phase === 'analyzing' ? phase : ''
  const measurement = phase === 'moving' || phase === 'analyzing' ? '' : phase
  return {
    active,
    tool: isShakeTuneTool(raw?.tool) ? raw.tool : null,
    phase: stage === 'analyzing' ? 'analyzing' : active ? 'moving' : null,
    measurement: active ? measurement : '',
    step: count(raw?.step),
    steps: count(raw?.steps),
    hold: holdOf(raw?.hold),
    live: !!raw?.live,
    message: typeof raw?.message === 'string' ? raw.message : '',
    lastResult: typeof raw?.last_result === 'string' && raw.last_result ? raw.last_result : null,
    lastError: typeof raw?.last_error === 'string' && raw.last_error ? raw.last_error : null,
  }
}

/** The tool a result path belongs to, from its folder. */
export function resultTool(path: string): ShakeTuneTool | null {
  const m = /^vo_shaketune\/([a-z_]+)\//.exec(path)
  return m && isShakeTuneTool(m[1]) ? m[1] : null
}

// ---------------------------------------------------------------- commands

export type ShaperOptions = { axis: 'all' | 'x' | 'y'; freqStart: number | null; freqEnd: number | null; accelPerHz: number | null; maxSmoothing: number | null }
export type BeltsOptions = { freqStart: number | null; freqEnd: number | null; accelPerHz: number | null }
export type SweepRange = { freqStart: number; freqEnd: number; accelPerHz: number }
export type VibrationsOptions = { size: number; minSpeed: number; maxSpeed: number; speedIncrement: number; accel: number; zHeight: number }
export type AxesMapOptions = { speed: number; accel: number; zHeight: number }
export type StaticOptions = { axis: 'x' | 'y' | 'a' | 'b'; frequency: number; duration: number; accelPerHz: number | null }

const opt = (name: string, v: number | null | undefined) => (v == null || !Number.isFinite(v) ? '' : gcode` ${name}=${v}`)

export const shaperCommand = (o: ShaperOptions) =>
  `AXES_SHAPER_CALIBRATION AXIS=${o.axis.toUpperCase()}${opt('FREQ_START', o.freqStart)}${opt('FREQ_END', o.freqEnd)}${opt('ACCEL_PER_HZ', o.accelPerHz)}${opt('MAX_SMOOTHING', o.maxSmoothing)}`

/**
 * The range and acceleration a sweep sends, without the values left at the printer's [resonance_tester]. Shake&Tune
 * lowers ACCEL_PER_HZ to fit the printer's acceleration limits only when none of them was given, and refuses a test
 * the operator's own values don't fit.
 */
export function sweepParams(o: SweepRange, defaults: SweepRange): BeltsOptions {
  const changed = (k: keyof SweepRange) => (o[k] === defaults[k] ? null : o[k])
  return { freqStart: changed('freqStart'), freqEnd: changed('freqEnd'), accelPerHz: changed('accelPerHz') }
}

export const beltsCommand = (o: BeltsOptions) => `COMPARE_BELTS_RESPONSES${opt('FREQ_START', o.freqStart)}${opt('FREQ_END', o.freqEnd)}${opt('ACCEL_PER_HZ', o.accelPerHz)}`

export const vibrationsCommand = (o: VibrationsOptions) =>
  `CREATE_VIBRATIONS_PROFILE${opt('SIZE', o.size)}${opt('MIN_SPEED', o.minSpeed)}${opt('MAX_SPEED', o.maxSpeed)}${opt('SPEED_INCREMENT', o.speedIncrement)}${opt('ACCEL', Math.round(o.accel))}${opt('Z_HEIGHT', o.zHeight)}`

export const axesMapCommand = (o: AxesMapOptions) => `AXES_MAP_CALIBRATION${opt('SPEED', o.speed)}${opt('ACCEL', Math.round(o.accel))}${opt('Z_HEIGHT', o.zHeight)}`

export const staticCommand = (o: StaticOptions) =>
  `EXCITATE_AXIS_AT_FREQ AXIS=${o.axis.toUpperCase()}${opt('FREQUENCY', o.frequency)}${opt('DURATION', Math.round(o.duration))}${opt('ACCEL_PER_HZ', o.accelPerHz)}`

/** Holds one frequency on X or Y until vo-status stops renewing it (LEASE=1); its frequency then follows the live socket. */
export const holdCommand = (axis: 'x' | 'y', freq: number) => `VO_SHAKETUNE_HOLD AXIS=${axis.toUpperCase()}${gcode` FREQUENCY=${Math.round(freq * 10) / 10}`} LEASE=1`

/** Sets a shaper for the session and stores it for Save config. */
export const applyShaperCommand = (axis: string, type: string, freq: number, damping?: number | null) =>
  `VO_SHAKETUNE_APPLY AXIS=${axis.toUpperCase()} SHAPER=${type.toLowerCase()}${gcode` FREQ=${Math.round(freq * 10) / 10}`}${damping != null && Number.isFinite(damping) && damping > 0 ? gcode` DAMPING=${Math.round(damping * 1000) / 1000}` : ''}`

/** The vibrations profile's number of speeds, as the module counts them, to tell the operator how long it runs. */
export const vibrationsSpeedCount = (o: Pick<VibrationsOptions, 'minSpeed' | 'maxSpeed' | 'speedIncrement'>) =>
  o.speedIncrement > 0 && o.maxSpeed > o.minSpeed ? Math.floor((o.maxSpeed - o.minSpeed) / o.speedIncrement) + 1 : 0

// ---------------------------------------------------------------- result files

/** A result file's name, read into its time and label: 20261206-213000.json or 20261206-213000-X.json. */
export function parseResultFilename(filename: string): { time: number | null; label: string | null } {
  const m = /^(\d{4})(\d{2})(\d{2})[-_](\d{2})(\d{2})(\d{2})(?:[-_](.+?))?\.json$/.exec(filename)
  if (!m) return { time: null, label: null }
  const [, y, mo, d, h, mi, s, label] = m
  const time = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)).getTime()
  return { time: Number.isFinite(time) ? time : null, label: label ?? null }
}

export type ResultEntry = { tool: ShakeTuneTool; filename: string; path: string; modified: number; time: number; label: string | null }

/** A tool folder's listing as result entries, newest first. */
export function resultEntries(tool: ShakeTuneTool, files: { filename: string; modified: number }[]): ResultEntry[] {
  return files
    .filter((f) => f.filename.endsWith('.json') && !f.filename.startsWith('.'))
    .map((f) => {
      const { time, label } = parseResultFilename(f.filename)
      return { tool, filename: f.filename, path: `${shakeTuneFolder(tool)}/${f.filename}`, modified: f.modified, time: time ?? f.modified * 1000, label }
    })
    .sort((a, b) => b.time - a.time || b.filename.localeCompare(a.filename))
}

// ---------------------------------------------------------------- reading helpers

type Json = unknown
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Obj = Record<string, any>

const isObj = (v: Json): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
const num = (v: Json): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const str = (v: Json): string | null => (typeof v === 'string' ? v : null)
/** An array of numbers; null where an entry isn't a finite number. */
const nums = (v: Json): number[] => (Array.isArray(v) ? v.map((x) => (typeof x === 'number' && Number.isFinite(x) ? x : NaN)) : [])
const matrix = (v: Json): number[][] => (Array.isArray(v) && v.every(Array.isArray) ? v.map(nums) : [])
const pair = (v: Json): [number, number] | null => {
  const p = nums(v)
  return p.length === 2 && p.every(Number.isFinite) ? [p[0], p[1]] : null
}
const strings = (v: Json): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])

/** A dict keyed by numbers, written as [key, value] pairs, or as an object. */
function pairs(v: Json): [number, Json][] {
  if (Array.isArray(v)) return v.filter((p): p is [number, Json] => Array.isArray(p) && p.length === 2 && typeof p[0] === 'number')
  if (isObj(v))
    return Object.entries(v)
      .map(([k, x]) => [Number(k), x] as [number, Json])
      .filter(([k]) => Number.isFinite(k))
  return []
}

export type Spectrogram = {
  /** Hz, one per row of pdata */
  freqs: number[]
  /** Seconds, one per column of pdata */
  times: number[]
  /** Power, rows by frequency, columns by time */
  pdata: number[][]
}

/**
 * The spectrogram under upstream's names, which are swapped: `t` holds the frequencies and `bins` the times, with
 * `pdata[i][j]` the power at t[i] and bins[j] (the analyzer's README). The rows are taken as whichever axis has their count.
 */
function spectrogram(d: Obj): Spectrogram | null {
  const t = nums(d.t)
  const bins = nums(d.bins)
  const pdata = matrix(d.pdata)
  if (!t.length || !bins.length || !pdata.length) return null
  if (pdata.length === t.length && pdata[0]?.length === bins.length) return { freqs: t, times: bins, pdata }
  if (pdata.length === bins.length && pdata[0]?.length === t.length) return { freqs: bins, times: t, pdata }
  return null
}

export function transpose(m: number[][]): number[][] {
  const rows = m.length
  const cols = m[0]?.length ?? 0
  const out: number[][] = Array.from({ length: cols }, () => new Array(rows))
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) out[c][r] = m[r][c]
  return out
}

/** Values on `from` taken onto `to`, as np.interp: linear, clamped at both ends. */
export function interp(to: number[], from: number[], values: number[]): number[] {
  if (!from.length) return to.map(() => NaN)
  return to.map((x) => {
    if (x <= from[0]) return values[0]
    if (x >= from[from.length - 1]) return values[from.length - 1]
    let lo = 0
    let hi = from.length - 1
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1
      if (from[mid] <= x) lo = mid
      else hi = mid
    }
    const f = (x - from[lo]) / (from[hi] - from[lo] || 1)
    return values[lo] + f * (values[hi] - values[lo])
  })
}

// ---------------------------------------------------------------- results

export type ResultBase = {
  tool: ShakeTuneTool
  name: string
  created: string | null
  params: Obj
  summary: string[]
  warnings: string[]
}

export type FreqPoint = { freq: number; psd: number }

export type FittedShaper = { name: string; freq: number; vals: number[]; vibrations: number; smoothing: number; maxAccel: number | null }

export type InputShaperData = {
  axis: string | null
  freqs: number[]
  psd: { sum: number[]; x: number[]; y: number[]; z: number[] }
  shapers: FittedShaper[]
  /** Klipper's choice: the shaper with the least vibrations for its smoothing */
  lowVibration: FittedShaper | null
  /** The shaper allowing the highest acceleration under 5% vibrations, when it differs from Klipper's choice */
  performance: FittedShaper | null
  recommendations: string[]
  peaks: FreqPoint[]
  peaksThreshold: [number, number] | null
  /** Main resonance and damping ratio */
  fr: number | null
  zeta: number | null
  scv: number | null
  maxSmoothing: number | null
  maxFreq: number | null
  spectrogram: Spectrogram | null
  /** A recording with no signal: no shapers, no peaks. */
  flat: boolean
  /** Klipper's choice is the highest frequency the search tried. */
  bestAtLimit: boolean
  /** The toolhead's measured response to the commanded acceleration, when the test recorded its moves. */
  frf: Frf | null
}

/** The measured response (vo-services `frf`): per point, with the delay and axis sign already taken out. */
export type Frf = {
  freqs: number[]
  mag_db: number[]
  phase_deg: number[]
  se_db: number[]
  se_deg: number[]
  coherence: number[]
  m: number[]
  /** NaN where the test didn't reach 3f */
  distortion_db: number[]
  delay_s: number | null
  /** [print time, change of the delay in s] */
  delay_steps: [number, number][]
  flipped: boolean
  /** Each a code (phase_offset, delay_out_of_range, delay_band_narrow, no_delay_fit, distortion, sample_gap) and its numbers */
  warnings: FrfWarning[]
}

export type FrfWarning = { code: string } & Record<string, number | string>

function frfData(v: Json): Frf | null {
  if (!isObj(v)) return null
  const freqs = nums(v.freqs)
  if (!freqs.length) return null
  return {
    freqs,
    mag_db: nums(v.mag_db),
    phase_deg: nums(v.phase_deg),
    se_db: nums(v.se_db),
    se_deg: nums(v.se_deg),
    coherence: nums(v.coherence),
    m: nums(v.m),
    distortion_db: nums(v.distortion_db),
    delay_s: num(v.delay_s),
    delay_steps: (Array.isArray(v.delay_steps) ? v.delay_steps : [])
      .map(nums)
      .filter((p) => p.length === 2 && p.every(Number.isFinite))
      .map((p) => [p[0], p[1]] as [number, number]),
    flipped: v.flipped === true,
    warnings: (Array.isArray(v.warnings) ? v.warnings : []).filter(
      (w: Json): w is FrfWarning => isObj(w) && typeof w.code === 'string',
    ),
  }
}

export type BeltSignal = { belt: string; psd: number[]; peaks: (FreqPoint & { index: number })[] }
/** A peak both belts have; `label` is the offset table's (α, β, …) */
export type PairedPeak = { label: string; a: FreqPoint; b: FreqPoint; freqOffset: number | null; ampOffset: number | null }

export type BeltsData = {
  kinematics: string | null
  freqs: number[]
  signal1: BeltSignal
  signal2: BeltSignal
  paired: PairedPeak[]
  unpaired1: FreqPoint[]
  unpaired2: FreqPoint[]
  /** Percent; null when it can't be computed (a flat signal) or the kinematics have no belt pair */
  similarity: number | null
  mhi: string | null
  maxFreq: number | null
  /** One belt much stronger than the other over a stretch of the swept range. */
  imbalance: BeltImbalance | null
  /** The swept band the figures read, in Hz. */
  band: [number, number] | null
}

/** The stronger belt, how many times stronger, and over which frequencies; `lowersHealth` when it lowered the MHI. */
export type BeltImbalance = { belt: string; ratio: number | null; from: number | null; to: number | null; lowersHealth: boolean }

export type VibrationsData = {
  kinematics: string | null
  accel: number | null
  speeds: number[]
  angles: number[]
  /** Energy, rows by angle (mapAngles), columns by speed (mapSpeeds); pooled, so its axes can be shorter */
  map: number[][]
  mapAngles: number[]
  mapSpeeds: number[]
  angleEnergy: number[]
  speedEnergy: { min: number[]; max: number[]; variance: number[]; metric: number[] }
  peakSpeeds: number[]
  /** [from, to, mean energy %] in mm/s, best first */
  goodSpeeds: [number, number, number][]
  /** [from, to, mean energy %] in degrees, best first */
  goodAngles: [number, number, number][]
  symmetry: number | null
  mainAngles: number[]
  motorFreqs: number[]
  globalMotorProfile: number[]
  motorProfiles: { angle: number; values: number[] }[]
  motorFr: number | null
  motorZeta: number | null
  motors: { name: string; config: Obj; registers: Record<string, Obj> }[]
  motorsDifferences: string | null
  maxFreq: number | null
}

export type AxesMapAxis = { name: string; direction: number[] | null; angleError: number | null; confidence: number | null; extrapolated: boolean }

export type AxesMapData = {
  /** `complete`, or `ambiguous` and `no_motion`, which suggest no map; null in a result from before they were reported. */
  mapState: 'complete' | 'ambiguous' | 'no_motion' | null
  /** Z was taken from gravity, as X and Y agreed with it. */
  zFromGravity: boolean
  mirrored: boolean
  axesMap: string | null
  current: string | null
  gravity: number | null
  noise: number | null
  quality: { status: string; messages: string[] } | null
  axes: AxesMapAxis[]
  euler: number[] | null
  /** Acceleration during each axis's move */
  traces: { t: number[]; x: number[]; y: number[]; z: number[] }[]
  accel: number | null
}

export type StaticData = { freq: number | null; duration: number | null; accelPerHz: number | null; spectrogram: Spectrogram | null; maxFreq: number | null }

export type ShakeTuneResult =
  | (ResultBase & { tool: 'input_shaper'; data: InputShaperData })
  | (ResultBase & { tool: 'belts'; data: BeltsData })
  | (ResultBase & { tool: 'vibrations'; data: VibrationsData })
  | (ResultBase & { tool: 'axes_map'; data: AxesMapData })
  | (ResultBase & { tool: 'static_freq'; data: StaticData })

/** A result file's JSON, or null when it isn't a Valve Oil Shake&Tune result. */
export function parseResult(raw: Json, fallbackTool?: ShakeTuneTool): ShakeTuneResult | null {
  if (!isObj(raw)) return null
  if (raw.format != null && raw.format !== 'vo-shaketune-result') return null
  const tool = isShakeTuneTool(raw.tool) ? raw.tool : fallbackTool
  if (!tool) return null
  const d = isObj(raw.data) ? raw.data : {}
  const base = {
    name: str(raw.name) ?? '',
    created: str(raw.created),
    params: isObj(raw.params) ? raw.params : {},
    summary: strings(raw.summary),
    warnings: strings(raw.warnings),
  }
  switch (tool) {
    case 'input_shaper':
      return { ...base, tool, data: inputShaperData(d, base.params, base.name) }
    case 'belts':
      return { ...base, tool, data: beltsData(d) }
    case 'vibrations':
      return { ...base, tool, data: vibrationsData(d, base.params) }
    case 'axes_map':
      return { ...base, tool, data: axesMapData(d, base.params) }
    case 'static_freq':
      return { ...base, tool, data: staticData(d, base.params) }
  }
}

export function inputShaperData(d: Obj, params: Obj = {}, name = ''): InputShaperData {
  const cal = isObj(d.calibration_data) ? d.calibration_data : {}
  const freqs = nums(cal.freq_bins ?? cal.freqs ?? d.freqs)
  const psd = { sum: nums(cal.psd_sum), x: nums(cal.psd_x), y: nums(cal.psd_y), z: nums(cal.psd_z) }
  const table = isObj(d.shaper_table_data) ? d.shaper_table_data : {}
  // The table's responses are on the spectrum's frequencies; Klipper's own results may be on each shaper's.
  const fromTable: FittedShaper[] = (Array.isArray(table.shapers) ? table.shapers : []).filter(isObj).map((s: Obj) => ({
    name: String(s.type ?? s.name ?? '').toLowerCase(),
    freq: num(s.frequency ?? s.freq) ?? NaN,
    vals: nums(s.vals),
    vibrations: num(s.vibrations ?? s.vibrs) ?? NaN,
    smoothing: num(s.smoothing) ?? NaN,
    maxAccel: num(s.max_accel),
  }))
  const fromKlipper: FittedShaper[] = (Array.isArray(d.shapers) ? d.shapers : []).filter(isObj).map((s: Obj) => {
    const vals = nums(s.vals)
    const bins = nums(s.freq_bins)
    return {
      name: String(s.name ?? '').toLowerCase(),
      freq: num(s.freq) ?? NaN,
      vals: bins.length === vals.length && bins.length && freqs.length ? interp(freqs, bins, vals) : vals,
      vibrations: num(s.vibrs) ?? NaN,
      smoothing: num(s.smoothing) ?? NaN,
      maxAccel: num(s.max_accel),
    }
  })
  const shapers = (fromKlipper.length ? fromKlipper : fromTable).filter((s) => s.name)
  const find = (n: string | undefined) => (n ? shapers.find((s) => s.name === n) ?? null : null)
  // `recommended` ([{role, type, freq}]) is what VO_SHAKETUNE_APPLY takes; shaper_choices is upstream's.
  const recommended: Obj[] = (Array.isArray(d.recommended) ? d.recommended : []).filter(isObj)
  const byRole = (...roles: string[]): FittedShaper | null => {
    const r = recommended.find((x) => roles.includes(String(x.role)))
    if (!r || typeof r.type !== 'string') return null
    const fit = find(r.type.toLowerCase())
    const freq = num(r.freq) ?? fit?.freq ?? NaN
    return fit ? { ...fit, freq } : { name: r.type.toLowerCase(), freq, vals: [], vibrations: NaN, smoothing: NaN, maxAccel: null }
  }
  const choices = strings(d.shaper_choices).map((c) => c.toLowerCase())
  const peakIdx = nums(d.peaks)
  const peakFreqs = nums(d.peaks_freqs)
  const peaks: FreqPoint[] = peakIdx.length
    ? peakIdx.map((i, k) => ({ freq: peakFreqs[k] ?? freqs[i], psd: psd.sum[i] })).filter((p) => Number.isFinite(p.freq))
    : peakFreqs.map((f) => ({ freq: f, psd: NaN }))
  const th = nums(d.peaks_threshold)
  const axis = str(params.axis) ?? (/^[xy]$/i.test(name.split('-').pop() ?? '') ? name.split('-').pop()! : null)
  return {
    axis: axis ? axis.toLowerCase() : null,
    freqs,
    psd,
    shapers,
    lowVibration: recommended.length ? byRole('low_vibrations', 'best') : find(choices[0]),
    performance: recommended.length ? byRole('performance') : find(choices[1]),
    recommendations: strings(table.recommendations).map((s) => s.trim().replace(/^->\s*/, '')),
    peaks,
    peaksThreshold: th.length === 2 && th.every(Number.isFinite) ? [th[0], th[1]] : null,
    fr: num(d.fr),
    zeta: num(d.zeta ?? table.damping_ratio),
    scv: num(d.scv ?? params.scv),
    maxSmoothing: num(d.max_smoothing ?? params.max_smoothing),
    maxFreq: num(d.max_freq ?? params.max_freq),
    spectrogram: spectrogram(d),
    flat: d.flat === true,
    bestAtLimit: d.best_at_search_limit === true,
    frf: frfData(d.frf),
  }
}

/** Upstream's peak entry: [index, freq, psd]. */
function peakTriple(v: Json): (FreqPoint & { index: number }) | null {
  if (!Array.isArray(v) || v.length < 3) return null
  const [i, f, p] = v
  return typeof i === 'number' && typeof f === 'number' && typeof p === 'number' ? { index: i, freq: f, psd: p } : null
}

function beltSignal(s: Json, fallbackName: string, freqs: number[]): BeltSignal {
  const o = isObj(s) ? s : {}
  const psd = nums(o.psd)
  return {
    belt: fallbackName,
    psd,
    peaks: nums(o.peaks)
      .filter((i) => Number.isInteger(i) && i >= 0 && i < psd.length)
      .map((i) => ({ index: i, freq: freqs[i], psd: psd[i] })),
  }
}

/** A belt's label without its axis, as `A` for `A (axis 1,-1)`. */
const beltName = (v: Json, fallback: string) => (str(v) ?? fallback).replace(/\s*\(.*\)\s*$/, '') || fallback

export function beltsData(d: Obj): BeltsData {
  const s1 = isObj(d.signal1) ? d.signal1 : {}
  const freqs = nums(s1.freqs ?? d.freqs)
  const signal1 = beltSignal(d.signal1, beltName(d.signal1_belt, 'A'), freqs)
  const signal2 = beltSignal(d.signal2, beltName(d.signal2_belt, 'B'), freqs)
  const paired: PairedPeak[] = []
  for (const p of Array.isArray(s1.paired_peaks) ? s1.paired_peaks : []) {
    if (!Array.isArray(p)) continue
    const a = peakTriple(p[0])
    const b = peakTriple(p[1])
    if (a && b) paired.push({ label: '', a: { freq: a.freq, psd: a.psd }, b: { freq: b.freq, psd: b.psd }, freqOffset: null, ampOffset: null })
  }
  // The offset table is per paired peak, in the same order; the analyzer computes it from each belt's own peak.
  const offsets: Obj[] = (Array.isArray(d.offsets) ? d.offsets : []).filter(isObj)
  paired.forEach((p, i) => {
    const o = offsets[i]
    p.label = (o && str(o.label)) || String(i + 1)
    p.freqOffset = o ? num(o.frequency_offset) : null
    p.ampOffset = o ? num(o.amplitude_offset) : null
  })
  const unpaired = (sig: Json, signal: BeltSignal) =>
    nums(isObj(sig) ? sig.unpaired_peaks : [])
      .filter((i) => Number.isInteger(i) && i >= 0 && i < signal.psd.length)
      .map((i) => ({ freq: freqs[i], psd: signal.psd[i] }))
  return {
    kinematics: str(d.kinematics),
    freqs,
    signal1,
    signal2,
    paired,
    unpaired1: unpaired(d.signal1, signal1),
    unpaired2: unpaired(d.signal2, signal2),
    similarity: num(d.similarity_factor),
    mhi: str(d.mhi),
    maxFreq: num(d.max_freq),
    imbalance: imbalanceOf(d.imbalance),
    band: pair(d.band),
  }
}

/**
 * The analysis's belt imbalance (rust/vo-services/src/shaketune/README.md): `{"state": "found", "stronger": "B",
 * "ratio": 1.42, "from_hz": 115, "to_hz": 145, "lowers_health": true}`, or another state with no imbalance found. An
 * earlier shape, `{"belt", "ratio", "range": [from, to]}`, is read too.
 */
export function imbalanceOf(v: Json): BeltImbalance | null {
  const o = Array.isArray(v) ? v.find(isObj) : v
  if (!isObj(o)) return null
  if (o.state != null && o.state !== 'found') return null
  const belt = str(o.stronger) ?? str(o.belt)
  if (!belt) return null
  const range = nums(o.range)
  const from = num(o.from_hz ?? o.from) ?? (Number.isFinite(range[0]) ? range[0] : null)
  const to = num(o.to_hz ?? o.to) ?? (Number.isFinite(range[1]) ? range[1] : null)
  const ratio = num(o.ratio)
  return { belt: beltName(belt, belt), ratio, from, to, lowersHealth: o.lowers_health === true || (o.lowers_health == null && ratio != null && ratio > 1.25) }
}

/** [start, end, energy] index ranges onto the axis's values. */
function ranges(v: Json, axis: number[]): [number, number, number][] {
  if (!Array.isArray(v)) return []
  return v
    .filter((r): r is number[] => Array.isArray(r) && r.length >= 2 && r.every((x) => typeof x === 'number'))
    .map((r) => [axis[r[0]], axis[r[1]], r[2] ?? NaN] as [number, number, number])
    .filter((r) => Number.isFinite(r[0]) && Number.isFinite(r[1]))
}

/** The second motor's differing settings, `{config: {...}, registers: {REG: {...}}}`, as `run_current: 1, CHOPCONF.toff: 3`. */
function differences(diff: Obj): string | null {
  const parts: string[] = []
  const walk = (o: Json, prefix: string) => {
    if (isObj(o)) for (const [k, v] of Object.entries(o)) walk(v, prefix ? `${prefix}.${k}` : k)
    else parts.push(`${prefix}: ${String(o)}`)
  }
  for (const [k, v] of Object.entries(diff)) walk(v, k === 'config' ? '' : k === 'registers' ? '' : k)
  return parts.length ? parts.join(', ') : null
}

export function vibrationsData(d: Obj, params: Obj = {}): VibrationsData {
  const speeds = nums(d.all_speeds)
  const angles = nums(d.all_angles)
  let map = matrix(d.spectrogram_data)
  let mapAngles = nums(d.spectrogram_angles)
  let mapSpeeds = nums(d.spectrogram_speeds)
  if (!mapAngles.length) mapAngles = angles
  if (!mapSpeeds.length) mapSpeeds = speeds
  // Rows are angles; take a transposed one too.
  if (map.length && map.length === mapSpeeds.length && map[0]?.length === mapAngles.length && mapSpeeds.length !== mapAngles.length) map = transpose(map)
  if (map.length !== mapAngles.length || map[0]?.length !== mapSpeeds.length) map = []
  // The angle energy is an array along all_angles, or [angle, energy] pairs.
  let angleEnergy = nums(d.all_angles_energy)
  if (angleEnergy.some((x) => Number.isNaN(x))) {
    const p = pairs(d.all_angles_energy)
    if (p.length && p.every(([, v]) => typeof v === 'number')) {
      const byAngle = new Map(p.map(([k, v]) => [k, v as number]))
      angleEnergy = angles.map((a) => byAngle.get(a) ?? NaN)
    }
  }
  const motorFreqs = nums(d.target_freqs)
  const motorProfiles = pairs(d.motor_profiles)
    .map(([angle, v]) => ({ angle, values: nums(v) }))
    .filter((m) => m.values.length)
  const motorList: Json[] = Array.isArray(d.motors) ? d.motors : Array.isArray(params.motors) ? params.motors : []
  const motors = motorList
    .filter(isObj)
    .map((m: Obj) => ({ name: String(m.name ?? m._name ?? ''), config: isObj(m.config) ? m.config : {}, registers: isObj(m.registers) ? m.registers : {} }))
  const diff = d.motors_config_differences
  return {
    kinematics: str(d.kinematics ?? params.kinematics),
    accel: num(d.accel ?? params.accel),
    speeds,
    angles,
    map,
    mapAngles,
    mapSpeeds,
    angleEnergy,
    speedEnergy: { min: nums(d.sp_min_energy), max: nums(d.sp_max_energy), variance: nums(d.sp_variance_energy), metric: nums(d.vibration_metric) },
    peakSpeeds: nums(d.vibration_peaks)
      .map((i) => speeds[i])
      .filter((s) => Number.isFinite(s)),
    goodSpeeds: ranges(d.good_speeds, speeds),
    goodAngles: ranges(d.good_angles, angles),
    symmetry: num(d.symmetry_factor),
    mainAngles: nums(d.main_angles ?? params.main_angles).filter(Number.isFinite),
    motorFreqs,
    globalMotorProfile: nums(d.global_motor_profile),
    motorProfiles,
    motorFr: num(d.motor_fr),
    motorZeta: num(d.motor_zeta),
    motors,
    motorsDifferences: typeof diff === 'string' ? diff : isObj(diff) ? differences(diff) : null,
    maxFreq: num(d.max_freq ?? params.max_freq),
  }
}

const AXES = ['X', 'Y', 'Z']

export function axesMapData(d: Obj, params: Obj = {}): AxesMapData {
  const dirs = Array.isArray(d.direction_vectors) ? d.direction_vectors : []
  const errors = nums(d.angle_errors)
  const conf = nums(d.confidences)
  const extrapolated = num(d.extrapolated_axis)
  const axes = AXES.map((name, i) => {
    const v = nums(dirs[i])
    return {
      name,
      direction: v.length === 3 && v.every(Number.isFinite) ? v : null,
      angleError: Number.isFinite(errors[i]) ? errors[i] : null,
      confidence: Number.isFinite(conf[i]) ? conf[i] : null,
      extrapolated: extrapolated === i,
    }
  })
  const traces = (Array.isArray(d.acceleration_data) ? d.acceleration_data : [])
    .map((entry: Json) => {
      if (!Array.isArray(entry) || entry.length < 2 || !Array.isArray(entry[1])) return null
      const [x, y, z] = entry[1].map(nums)
      return { t: nums(entry[0]), x: x ?? [], y: y ?? [], z: z ?? [] }
    })
    .filter((x: unknown): x is AxesMapData['traces'][number] => !!x)
  const q = d.quality_status
  const euler = nums(d.euler_angles)
  const formatted = str(d.formatted_direction_vector)
  const state = d.map_state
  return {
    mapState: state === 'complete' || state === 'ambiguous' || state === 'no_motion' ? state : formatted === 'no motion seen' ? 'no_motion' : null,
    zFromGravity: d.z_from_gravity === true,
    mirrored: d.mirrored === true,
    axesMap: formatted,
    current: str(d.current_axes_map ?? params.current_axes_map),
    gravity: num(d.gravity),
    noise: num(d.noise_level),
    quality: isObj(q) ? { status: String(q.status ?? ''), messages: strings(q.messages) } : null,
    axes,
    euler: euler.length === 3 && euler.every(Number.isFinite) ? euler : null,
    traces,
    accel: num(d.accel ?? params.accel),
  }
}

export function staticData(d: Obj, params: Obj = {}): StaticData {
  return {
    freq: num(d.freq ?? params.freq),
    duration: num(d.duration ?? params.duration),
    accelPerHz: num(d.accel_per_hz ?? params.accel_per_hz),
    spectrogram: spectrogram(d),
    maxFreq: num(d.max_freq ?? params.max_freq),
  }
}

/** Is the formatted axes map one Klipper can take (each of x, y, z once, signed)? */
export const isValidAxesMap = (s: string | null): s is string => !!s && /^-?[xyz],\s*-?[xyz],\s*-?[xyz]$/i.test(s) && new Set(s.replace(/[-\s]/g, '').split(',')).size === 3

/** An axes_map written as Klipper's config takes it, without spaces. */
export const compactAxesMap = (s: string) => s.replace(/\s+/g, '').toLowerCase()

/** Peak of each column, for a spectrogram's highest power per frequency over time. */
export const rowMax = (m: number[][]) => m.map((row) => row.reduce((a, b) => (Number.isFinite(b) && b > a ? b : a), 0))
