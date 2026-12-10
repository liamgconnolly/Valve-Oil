// One Shake&Tune result drawn as charts and tables, per tool.
import { memo, useMemo, useState } from 'react'
import { Check, ChevronDown, TriangleAlert } from 'lucide-react'
import { confirm } from '../ui'
import { send } from '../control/common'
import { Stat } from './common'
import { ChartFrame, Heatmap, LineChart, PolarEnergy, SERIES, TraceChart, fmtValue, type ChartMark, type LineSeries } from './ShakeTuneCharts'
import {
  applyShaperCommand,
  compactAxesMap,
  isValidAxesMap,
  rowMax,
  transpose,
  type AxesMapData,
  type BeltsData,
  type FittedShaper,
  type InputShaperData,
  type ShakeTuneResult,
  type StaticData,
  type VibrationsData,
  type FrfWarning,
} from './shaketune'
import { t, type MessageKey } from '../../i18n'
import { DB_FLOOR, psdDb, shaperDefs, shaperResponse } from './shaper-math'
import { MEASURED_PLANT_GATE_PASSED, SHAPER_LIMITS, TUNER_MAX_FREQ, combined, lowCoherenceBands, plantOn, shaperBode, tunerShaper, tunerState, type Frf } from './bode'

const hz = (v: number) => `${Math.round(v)}`
const mmps = (v: number) => `${Math.round(v)}`
const deg = (v: number) => `${Math.round(v)}°`
const secs = (v: number) => `${Math.round(v)}`
const GOOD_BAND = 'rgb(27 175 122 / 0.13)'

/**
 * A result's charts depend only on the result and whether the printer is busy, so a page that re-renders for anything
 * else (the live accelerometer's peaks, a print's progress) leaves them as they are.
 */
export const ShakeTuneResultView = memo(function ShakeTuneResultView({ result, busy }: { result: ShakeTuneResult; busy: boolean }) {
  return (
    <div className="grid gap-4">
      {result.warnings.length > 0 && (
        <div className="tone-warn grid gap-1.5 rounded-xl px-3.5 py-2.5 text-[12.5px]">
          {result.warnings.map((w, i) => (
            <span key={i} className="flex items-start gap-2 text-ink">
              <TriangleAlert size={14} className="mt-0.5 flex-none text-warn" />
              {w}
            </span>
          ))}
        </div>
      )}
      {result.tool === 'input_shaper' && <InputShaperView data={result.data} busy={busy} />}
      {result.tool === 'belts' && <BeltsView data={result.data} />}
      {result.tool === 'vibrations' && <VibrationsView data={result.data} />}
      {result.tool === 'axes_map' && <AxesMapView data={result.data} />}
      {result.tool === 'static_freq' && <StaticView data={result.data} />}
      {result.summary.length > 0 && <ConsoleSummary lines={result.summary} />}
    </div>
  )
})

function ConsoleSummary({ lines }: { lines: string[] }) {
  const [open, setOpen] = useState(false)
  return (
    <div>
      <button type="button" className="btn btn-sm btn-ghost" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <ChevronDown size={14} className={open ? 'rotate-180' : ''} /> {t('tune.shaketune.console_output')}
      </button>
      {open && <pre className="mt-2 overflow-x-auto rounded-lg bg-inset px-3 py-2 text-[12px] leading-snug whitespace-pre-wrap text-ink-2">{lines.join('\n')}</pre>}
    </div>
  )
}

// ---------------------------------------------------------------- input shaper

function InputShaperView({ data, busy }: { data: InputShaperData; busy: boolean }) {
  const [allShapers, setAllShapers] = useState(false)
  // Power in dB over log frequency by default, as a Bode plot; linear shows Klipper's own scale.
  const [linear, setLinear] = useState(false)
  // dB relative to the summed spectrum's peak.
  const peak = Math.max(0, ...data.psd.sum.filter(Number.isFinite))
  const db = (y: number[]) => (linear ? y : psdDb(y, peak))
  const dbOf = (v: number) => (linear ? v : psdDb([v], peak)[0])
  const axis = data.axis
  const recommended = [data.performance, data.lowVibration].filter((s): s is FittedShaper => !!s)
  const highlighted = new Set(recommended.map((s) => s.name))
  const maxFreq = data.maxFreq ?? undefined

  const series: LineSeries[] = [
    { name: t('tune.shaketune.psd_sum'), color: 'var(--series-7)', y: db(data.psd.sum), fill: !linear, width: 2 },
    { name: 'X', color: 'var(--series-1)', y: db(data.psd.x), width: 1 }, // i18n-ignore
    { name: 'Y', color: 'var(--series-3)', y: db(data.psd.y), width: 1 }, // i18n-ignore
    { name: 'Z', color: 'var(--series-4)', y: db(data.psd.z), width: 1 }, // i18n-ignore
  ].filter((s) => s.y.length)
  const shown = data.shapers.filter((s) => allShapers || highlighted.has(s.name))
  shown.forEach((s, i) => {
    // Klipper's vals scale the PSD (vals·psd), so in dB they share the left axis as a power ratio.
    if (s.vals.length) series.push({ name: s.name.toUpperCase(), color: SERIES[(i + 1) % SERIES.length], y: linear ? s.vals : psdDb(s.vals, 1), right: linear, dash: true, width: highlighted.has(s.name) ? 1.8 : 1.1 })
  })
  const marks: ChartMark[] = data.peaks.map((p, i) => ({ x: p.freq, y: dbOf(p.psd), label: String(i + 1), color: 'var(--ink)' }))
  const thresholds = data.peaksThreshold
    ? [
        { y: dbOf(data.peaksThreshold[0]), color: 'var(--ink-3)', label: t('tune.shaketune.peak_threshold') },
        { y: dbOf(data.peaksThreshold[1]), color: 'var(--series-8)', label: t('tune.shaketune.effect_threshold') },
      ]
    : []

  const apply = async (s: FittedShaper) => {
    if (!axis) return
    if (
      await confirm({
        title: t('tune.shaketune.apply_title', { axis: axis.toUpperCase() }),
        body: t('tune.shaketune.apply_body', { type: s.name.toUpperCase(), freq: s.freq.toFixed(1), axis: axis.toUpperCase() }),
        confirm: t('tune.shaketune.apply'),
      })
    )
      send(applyShaperCommand(axis, s.name, s.freq, data.zeta))
  }

  const spectro = useMemo(() => (data.spectrogram ? transpose(data.spectrogram.pdata) : null), [data.spectrogram])

  return (
    <>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {data.performance && <Stat label={t('tune.shaketune.for_performance')} value={`${data.performance.name.toUpperCase()} ${data.performance.freq.toFixed(1)}`} unit="Hz" hot />}
        {data.lowVibration && <Stat label={data.performance ? t('tune.shaketune.for_low_vibrations') : t('tune.shaketune.best_shaper')} value={`${data.lowVibration.name.toUpperCase()} ${data.lowVibration.freq.toFixed(1)}`} unit="Hz" hot={!data.performance} />}
        {data.zeta != null && <Stat label={t('tune.shaketune.damping_ratio')} value={data.zeta.toFixed(3)} unit="ζ" />}
        {data.fr != null && <Stat label={t('tune.shaketune.main_resonance')} value={data.fr.toFixed(1)} unit="Hz" />}
      </div>
      {axis && recommended.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          {recommended.map((s) => (
            <button key={s.name} className="btn btn-sm" disabled={busy} onClick={() => apply(s)}>
              <Check size={14} /> {t('tune.shaketune.apply_shaper', { type: s.name.toUpperCase(), freq: s.freq.toFixed(1), axis: axis.toUpperCase() })}
            </button>
          ))}
        </div>
      )}
      <ChartFrame
        title={t('tune.shaketune.chart_spectrum', { axis: (axis ?? '').toUpperCase() })}
        legend={series.map((s) => ({ name: s.name, color: s.color, dash: s.dash }))}
        unit={linear ? undefined : t('tune.shaketune.unit_db_peak')}
        aside={
          <>
            <button type="button" className="btn btn-sm btn-ghost" aria-pressed={!linear} onClick={() => setLinear((l) => !l)}>
              {t('tune.shaketune.scale_db')}
            </button>
            {data.shapers.length > recommended.length && (
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => setAllShapers((a) => !a)}>
                {allShapers ? t('tune.shaketune.recommended_only') : t('tune.shaketune.all_shapers')}
              </button>
            )}
          </>
        }
      >
        <LineChart x={data.freqs} series={series} marks={marks} hlines={thresholds} xLabel={hz} xMax={maxFreq} height={260} logX={!linear} />
      </ChartFrame>
      {shown.length > 0 && <ShaperBode data={data} shapers={shown} />}
      {axis && data.fr != null && data.freqs.length > 0 && tunerShaper(data.lowVibration ?? data.performance) && (
        <ShaperTuner
          data={data}
          axis={axis}
          fr={data.fr}
          busy={busy}
          // The measured response is used only once the printer check has passed.
          frf={MEASURED_PLANT_GATE_PASSED ? data.frf : null}
          initial={data.lowVibration ?? data.performance}
        />
      )}
      {data.shapers.length > 0 && (
        <div className="-mx-2 overflow-x-auto">
          <table className="table text-[12.5px]">
            <thead>
              <tr>
                <th>{t('tune.shaper.col_shaper')}</th>
                <th className="text-right">{t('tune.shaper.col_frequency')}</th>
                <th className="text-right">{t('tune.shaper.col_vibrations')}</th>
                <th className="text-right">{t('tune.shaper.col_smoothing')}</th>
                <th className="text-right">{t('tune.shaper.col_max_accel')}</th>
              </tr>
            </thead>
            <tbody>
              {data.shapers.map((s) => (
                <tr key={s.name} className={highlighted.has(s.name) ? 'font-semibold text-accent-ink' : ''}>
                  <td>{s.name.toUpperCase()}</td>
                  <td className="num text-right">{s.freq.toFixed(1)} Hz</td>
                  <td className="num text-right">{(s.vibrations * 100).toFixed(1)}%</td>
                  <td className="num text-right">{s.smoothing.toFixed(3)}</td>
                  <td className="num text-right">{s.maxAccel != null ? `${Math.round(s.maxAccel)} mm/s²` : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {data.peaks.length > 0 && (
        <div className="text-[12.5px] text-ink-2">
          {t('tune.shaketune.peaks', { count: data.peaks.length, list: data.peaks.map((p, i) => `${i + 1}: ${p.freq.toFixed(1)} Hz`).join(', ') })}
        </div>
      )}
      {data.spectrogram && spectro && (
        <ChartFrame title={t('tune.shaketune.chart_spectrogram')} unit={t('tune.shaketune.axis_time_freq')}>
          <Heatmap matrix={spectro} cols={data.spectrogram.freqs} rows={data.spectrogram.times} xLabel={hz} yLabel={secs} xMax={maxFreq} height={220} />
        </ChartFrame>
      )}
    </>
  )
}

/**
 * Each shaper's own response H(f) as a Bode plot (magnitude in dB, phase in degrees, over log frequency), and the
 * spectrum after shaping estimated as PSD·|H|². The phase is the shaper's own; the printer's is in the tuner.
 */
function ShaperBode({ data, shapers }: { data: InputShaperData; shapers: FittedShaper[] }) {
  const zeta = data.zeta ?? 0.1 // Klipper's DEFAULT_DAMPING_RATIO
  const curves = shapers.map((s, i) => {
    let r = null
    try {
      r = shaperResponse(shaperDefs(s.name, s.freq, zeta), data.freqs)
    } catch {
      // A shaper this view doesn't know is left out.
    }
    return { name: s.name.toUpperCase(), color: SERIES[(i + 1) % SERIES.length], r }
  })
  const psd = psdDb(data.psd.sum)
  const known = curves.flatMap((c) => (c.r ? [{ ...c, r: c.r }] : []))
  if (!known.length) return null
  const maxFreq = data.maxFreq ?? undefined
  const mag: LineSeries[] = known.map((c) => ({ name: c.name, color: c.color, y: c.r.db.map((v) => Math.max(DB_FLOOR, v)) }))
  const phase: LineSeries[] = known.map((c) => ({ name: c.name, color: c.color, y: c.r.phase }))
  const after: LineSeries[] = [
    { name: t('tune.shaketune.psd_sum'), color: 'var(--series-7)', y: psd, width: 2 },
    ...known.map((c) => ({ name: t('tune.shaketune.after_shaping', { type: c.name }), color: c.color, y: psd.map((v, i) => Math.max(DB_FLOOR, v + c.r.db[i])), dash: true })),
  ]
  const legend = (s: LineSeries[]) => s.map((l) => ({ name: l.name, color: l.color, dash: l.dash }))
  return (
    <>
      <ChartFrame title={t('tune.shaketune.chart_shaper_magnitude')} legend={legend(mag)} unit={t('tune.shaketune.unit_db')}>
        <LineChart x={data.freqs} series={mag} xLabel={hz} xMax={maxFreq} height={200} logX />
      </ChartFrame>
      <ChartFrame title={t('tune.shaketune.chart_shaper_phase')} legend={legend(phase)} unit={t('tune.shaketune.unit_deg')}>
        <LineChart x={data.freqs} series={phase} xLabel={hz} xMax={maxFreq} height={200} logX />
      </ChartFrame>
      <ChartFrame title={t('tune.shaketune.chart_after_shaping')} legend={legend(after)} unit={t('tune.shaketune.unit_db_peak')}>
        <LineChart x={data.freqs} series={after} xLabel={hz} xMax={maxFreq} height={220} logX />
      </ChartFrame>
      <p className="text-[12.5px] text-ink-2">{t('tune.shaketune.after_shaping_note')}</p>
      <details className="text-[12.5px] text-ink-2">
        <summary className="cursor-pointer font-semibold">{t('tune.shaketune.shaping_explainer_title')}</summary>
        <p className="mt-1">{t('tune.shaketune.shaping_explainer')}</p>
      </details>
    </>
  )
}

/**
 * Pick a shaper type, frequency and damping and see the plant times the shaper as a Bode plot, with Klipper's predicted
 * vibrations, smoothing and max_accel. Apply sets it now and stages it for the next SAVE_CONFIG; saving stays with the
 * existing flow.
 */
export function ShaperTuner({ data, axis, fr, busy, frf, initial }: { data: InputShaperData; axis: string; fr: number; busy: boolean; frf: Frf | null; initial: FittedShaper | null }) {
  const zeta0 = data.zeta ?? 0.1
  const [type, setType] = useState(tunerShaper(initial) ?? 'mzv')
  const [freq, setFreq] = useState(initial?.freq ?? fr)
  // The field's text, so it can be cleared while typing; the last valid number drives the tuner.
  const [dampingText, setDampingText] = useState(String(zeta0))
  const [damping, setDamping] = useState(zeta0)
  const st = useMemo(() => tunerState({ axis, type, freq, zeta: damping, freqs: data.freqs, psd: data.psd.sum, scv: data.scv }), [axis, type, freq, damping, data])
  const lim = SHAPER_LIMITS[type]
  const plant = useMemo(() => plantOn(data.freqs, fr, zeta0, frf), [data.freqs, fr, zeta0, frf])
  const shaper = shaperBode(type, st.freq, st.zeta, data.freqs)
  const both = combined(plant, shaper)
  const bands = plant.coherence ? lowCoherenceBands(data.freqs, plant.coherence).map((b) => ({ ...b, color: 'color-mix(in srgb, var(--color-ink-3) 18%, transparent)' })) : []
  const plantName = plant.measured ? t('tune.shaketune.tuner_plant_measured') : t('tune.shaketune.tuner_plant_model')
  const T = type.toUpperCase()
  const mag: LineSeries[] = [
    { name: plantName, color: 'var(--series-7)', y: plant.db, dash: !plant.measured },
    { name: T, color: 'var(--series-2)', y: shaper.db.map((v) => Math.max(DB_FLOOR, v)), width: 1 },
    { name: t('tune.shaketune.tuner_combined', { type: T }), color: 'var(--series-1)', y: both.db.map((v) => Math.max(DB_FLOOR, v)), width: 2 },
  ]
  const phase: LineSeries[] = [
    { name: plantName, color: 'var(--series-7)', y: plant.phase, dash: !plant.measured },
    { name: T, color: 'var(--series-2)', y: shaper.phase, width: 1 },
    { name: t('tune.shaketune.tuner_combined', { type: T }), color: 'var(--series-1)', y: both.phase, width: 2 },
  ]
  const legend = (s: LineSeries[]) => s.map((l) => ({ name: l.name, color: l.color, dash: l.dash }))
  const vlines = [{ x: st.freq, color: 'var(--series-2)' }]
  const apply = async () => {
    if (
      await confirm({
        title: t('tune.shaketune.apply_title', { axis: axis.toUpperCase() }),
        body: t('tune.shaketune.tuner_apply_body', { type: T, freq: st.freq.toFixed(1), damping: st.zeta.toFixed(3), axis: axis.toUpperCase() }),
        confirm: t('tune.shaketune.apply'),
      })
    )
      send(st.command)
  }
  return (
    <section className="flex flex-col gap-3 rounded-lg border border-line p-3">
      <span className="text-[13px] font-semibold">{t('tune.shaketune.tuner_title', { axis: axis.toUpperCase() })}</span>
      <div className="flex flex-wrap items-end gap-3 text-[12.5px]">
        <label className="flex flex-col gap-1">
          {t('tune.shaketune.tuner_type')}
          <select className="select select-sm" value={type} onChange={(e) => setType(e.target.value)}>
            {Object.keys(SHAPER_LIMITS).map((k) => (
              <option key={k} value={k}>
                {k.toUpperCase()}
              </option>
            ))}
          </select>
        </label>
        <label className="flex min-w-[220px] flex-1 flex-col gap-1">
          {t('tune.shaketune.tuner_freq', { freq: st.freq.toFixed(1) })}
          <input type="range" min={lim.minFreq} max={TUNER_MAX_FREQ} step={0.2} value={st.freq} className="accent-[var(--accent)]" onChange={(e) => setFreq(Number(e.target.value))} />
        </label>
        <label className="flex flex-col gap-1">
          {t('tune.shaketune.tuner_damping')}
          <input type="number" className="input input-sm w-24" min={0.01} max={lim.maxDamping} step={0.001} value={dampingText}
            onChange={(e) => {
              setDampingText(e.target.value)
              if (Number.isFinite(e.target.valueAsNumber)) setDamping(e.target.valueAsNumber)
            }}
            onBlur={() => setDampingText(String(st.zeta))}
          />
        </label>
      </div>
      <div className="grid grid-cols-3 gap-2">
        <Stat label={t('tune.shaketune.tuner_vibrations')} value={(st.vibrations * 100).toFixed(1)} unit="%" hot />
        <Stat label={t('tune.shaper.col_smoothing')} value={st.smoothing.toFixed(3)} unit="mm" />
        <Stat label={t('tune.shaper.col_max_accel')} value={String(Math.round(st.maxAccel))} unit="mm/s²" />
      </div>
      <p className="text-[12.5px] text-ink-2">
        {plant.measured
          ? t('tune.shaketune.tuner_plant_measured_note', { ms: ((frf?.delay_s ?? 0) * 1000).toFixed(2) })
          : t('tune.shaketune.tuner_plant_model_note', { fr: fr.toFixed(1), zeta: zeta0.toFixed(3) })}
      </p>
      <ChartFrame title={t('tune.shaketune.tuner_chart_magnitude')} legend={legend(mag)} unit={t('tune.shaketune.unit_db')}>
        <LineChart x={data.freqs} series={mag} bands={bands} vlines={vlines} xLabel={hz} xMax={data.maxFreq ?? undefined} height={220} logX />
      </ChartFrame>
      <ChartFrame title={t('tune.shaketune.tuner_chart_phase')} legend={legend(phase)} unit={t('tune.shaketune.unit_deg')}>
        <LineChart x={data.freqs} series={phase} bands={bands} vlines={vlines} xLabel={hz} xMax={data.maxFreq ?? undefined} height={200} logX />
      </ChartFrame>
      {bands.length > 0 && <p className="text-[12.5px] text-ink-2">{t('tune.shaketune.tuner_coherence_note')}</p>}
      {plant.measured && frf && (frf.flipped || frf.warnings.length > 0) && (
        <ul className="list-disc pl-5 text-[12.5px] text-warn">
          {frf.flipped && <li>{t('tune.shaketune.frf_flipped')}</li>}
          {frf.warnings.map((w, i) => (
            <li key={i}>{frfWarningText(w)}</li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <button className="btn btn-sm" disabled={busy} onClick={apply}>
          <Check size={14} /> {t('tune.shaketune.apply_shaper', { type: T, freq: st.freq.toFixed(1), axis: axis.toUpperCase() })}
        </button>
        <span className="text-[12.5px] text-ink-2">{t('tune.shaketune.tuner_temporary')}</span>
      </div>
    </section>
  )
}

const FRF_WARNINGS: Record<string, MessageKey> = {
  phase_offset: 'tune.shaketune.frf_warn_phase_offset',
  delay_out_of_range: 'tune.shaketune.frf_warn_delay_out_of_range',
  delay_band_narrow: 'tune.shaketune.frf_warn_delay_band_narrow',
  no_delay_fit: 'tune.shaketune.frf_warn_no_delay_fit',
  distortion: 'tune.shaketune.frf_warn_distortion',
  sample_gap: 'tune.shaketune.frf_warn_sample_gap',
}

/** A response warning in the UI's language; one this UI doesn't know, by its code. */
function frfWarningText(w: FrfWarning): string {
  const key = FRF_WARNINGS[w.code]
  if (!key) return t('tune.shaketune.frf_warn_unknown', { code: w.code })
  const num = (k: string, d: number) => (typeof w[k] === 'number' ? (w[k] as number).toFixed(d) : '?')
  return t(key, { deg: num('deg', 0), ms: num('ms', 2), fr: num('fr', 1), db: num('db', 1) })
}

// ---------------------------------------------------------------- belts

function BeltsView({ data }: { data: BeltsData }) {
  const s1 = data.signal1
  const s2 = data.signal2
  const series: LineSeries[] = [
    { name: t('tune.shaketune.belt', { name: s1.belt }), color: 'var(--series-1)', y: s1.psd, width: 1.8 },
    { name: t('tune.shaketune.belt', { name: s2.belt }), color: 'var(--series-2)', y: s2.psd, width: 1.8 },
  ]
  const marks: ChartMark[] = [
    ...data.paired.flatMap((p) => [
      { x: p.a.freq, y: p.a.psd, label: `${p.label}1`, color: 'var(--series-1)' },
      { x: p.b.freq, y: p.b.psd, label: `${p.label}2`, color: 'var(--series-2)' },
    ]),
    ...data.unpaired1.map((p, i) => ({ x: p.freq, y: p.psd, label: String(i + 1), color: 'var(--series-1)' })),
    ...data.unpaired2.map((p, i) => ({ x: p.freq, y: p.psd, label: String(data.unpaired1.length + i + 1), color: 'var(--series-2)' })),
  ]
  return (
    <>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Stat label={t('tune.shaketune.similarity')} value={data.similarity != null ? data.similarity.toFixed(1) : t('tune.shaketune.not_available')} unit={data.similarity != null ? '%' : ''} hot />
        {data.mhi && (
          <div className="tile">
            <span className="section-label">{t('tune.shaketune.mechanical_health')}</span>
            <span className="v text-[15px]!">{data.mhi}</span>
          </div>
        )}
        {data.imbalance && (
          <Stat
            label={t('motion.result.stronger', { belt: data.imbalance.belt })}
            value={data.imbalance.ratio != null ? `×${data.imbalance.ratio.toFixed(2)}` : '—'}
            unit={data.imbalance.from != null && data.imbalance.to != null ? t('motion.result.range_hz', { from: Math.round(data.imbalance.from), to: Math.round(data.imbalance.to) }) : ''}
          />
        )}
        {(data.unpaired1.length > 0 || data.unpaired2.length > 0) && <Stat label={t('tune.shaketune.unpaired_peaks')} value={String(data.unpaired1.length + data.unpaired2.length)} unit="" />}
      </div>
      <ChartFrame title={t('tune.shaketune.chart_belts')} legend={series.map((s) => ({ name: s.name, color: s.color }))}>
        <LineChart x={data.freqs} series={series} marks={marks} xLabel={hz} xMax={data.maxFreq ?? undefined} height={260} />
      </ChartFrame>
      {data.paired.length > 0 && (
        <div className="-mx-2 overflow-x-auto">
          <table className="table text-[12.5px]">
            <thead>
              <tr>
                <th>{t('tune.shaketune.col_peak')}</th>
                <th className="text-right">{t('tune.shaketune.belt', { name: s1.belt })}</th>
                <th className="text-right">{t('tune.shaketune.belt', { name: s2.belt })}</th>
                <th className="text-right">{t('tune.shaketune.col_freq_delta')}</th>
                <th className="text-right">{t('tune.shaketune.col_amp_delta')}</th>
              </tr>
            </thead>
            <tbody>
              {data.paired.map((p, i) => {
                const freqGap = p.freqOffset ?? Math.abs(p.a.freq - p.b.freq)
                const amp = p.ampOffset ?? (Math.max(p.a.psd, p.b.psd) > 0 ? (Math.abs(p.a.psd - p.b.psd) / Math.max(p.a.psd, p.b.psd)) * 100 : 0)
                return (
                  <tr key={i}>
                    <td>{p.label}</td>
                    <td className="num text-right">{p.a.freq.toFixed(1)} Hz</td>
                    <td className="num text-right">{p.b.freq.toFixed(1)} Hz</td>
                    <td className="num text-right">{freqGap.toFixed(1)} Hz</td>
                    <td className="num text-right">{amp.toFixed(1)}%</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </>
  )
}

// ---------------------------------------------------------------- vibrations

function VibrationsView({ data }: { data: VibrationsData }) {
  const speedSeries: LineSeries[] = [
    { name: t('tune.shaketune.energy_max'), color: 'var(--series-7)', y: data.speedEnergy.max },
    { name: t('tune.shaketune.energy_min'), color: 'var(--series-3)', y: data.speedEnergy.min },
    { name: t('tune.shaketune.energy_variance'), color: 'var(--series-4)', y: data.speedEnergy.variance, dash: true },
    // Upstream draws the vibrations metric against its own axis: it is orders of magnitude above the others.
    { name: t('tune.shaketune.energy_metric'), color: 'var(--series-8)', y: data.speedEnergy.metric, width: 2, right: true },
  ].filter((s) => s.y.length)
  const metricAt = (speed: number) => {
    const i = data.speeds.indexOf(speed)
    return i >= 0 ? data.speedEnergy.metric[i] : NaN
  }
  // The motor profiles run to max_freq (1000 Hz), but what they show sits low; end the axis past the last of it.
  const profileMax = Math.max(0, ...data.globalMotorProfile.filter(Number.isFinite))
  const lastIndex = data.globalMotorProfile.reduce((last, v, i) => (v > profileMax * 0.01 ? i : last), -1)
  const motorXMax = lastIndex >= 0 ? Math.min(data.maxFreq ?? Infinity, Math.max(100, Math.ceil((data.motorFreqs[lastIndex] * 1.2) / 50) * 50)) : data.maxFreq ?? undefined
  const motorSeries: LineSeries[] = [
    ...(data.globalMotorProfile.length ? [{ name: t('tune.shaketune.motors_combined'), color: 'var(--series-7)', y: data.globalMotorProfile, width: 2, fill: true }] : []),
    ...data.motorProfiles.map((m, i) => ({ name: t('tune.shaketune.motor_at', { angle: m.angle }), color: SERIES[i % SERIES.length], y: m.values, dash: true })),
  ]
  return (
    <>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {data.symmetry != null && <Stat label={t('tune.shaketune.symmetry')} value={data.symmetry.toFixed(1)} unit="%" hot />}
        {data.motorFr != null && <Stat label={t('tune.shaketune.motor_resonance')} value={data.motorFr.toFixed(1)} unit="Hz" />}
        {data.motorZeta != null && <Stat label={t('tune.shaketune.damping_ratio')} value={data.motorZeta.toFixed(3)} unit="ζ" />}
        {data.accel != null && <Stat label={t('tune.shaketune.accel')} value={String(Math.round(data.accel))} unit="mm/s²" />}
      </div>
      {data.goodSpeeds.length > 0 && (
        <div className="text-[12.5px] text-ink-2">
          <span className="font-semibold text-ink">{t('tune.shaketune.good_speeds')}</span>{' '}
          {data.goodSpeeds.map(([a, b]) => t('tune.shaketune.range_mmps', { from: a.toFixed(0), to: b.toFixed(0) })).join(', ')}
        </div>
      )}
      {data.peakSpeeds.length > 0 && (
        <div className="text-[12.5px] text-ink-2">
          <span className="font-semibold text-ink">{t('tune.shaketune.avoid_speeds')}</span> {data.peakSpeeds.map((s) => `${s.toFixed(0)} mm/s`).join(', ')}
        </div>
      )}
      <ChartFrame title={t('tune.shaketune.chart_speed_energy')} legend={speedSeries.map((s) => ({ name: s.name, color: s.color, dash: s.dash }))}>
        <LineChart
          x={data.speeds}
          series={speedSeries}
          marks={data.peakSpeeds.map((s, i) => ({ x: s, y: metricAt(s), label: String(i + 1), color: 'var(--series-8)', right: true }))}
          bands={data.goodSpeeds.map(([from, to]) => ({ from, to, color: GOOD_BAND }))}
          xLabel={mmps}
          height={220}
        />
      </ChartFrame>
      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_260px]">
        {data.map.length > 0 && (
          <ChartFrame title={t('tune.shaketune.chart_vibrations_map')} unit={t('tune.shaketune.axis_speed_angle')}>
            <Heatmap matrix={data.map} cols={data.mapSpeeds} rows={data.mapAngles} xLabel={mmps} yLabel={deg} height={240} />
          </ChartFrame>
        )}
        {data.angleEnergy.length > 0 && (
          <ChartFrame title={t('tune.shaketune.chart_angle_energy')}>
            <PolarEnergy angles={data.angles} energy={data.angleEnergy} good={data.goodAngles} mainAngles={data.mainAngles} />
          </ChartFrame>
        )}
      </div>
      {data.goodAngles.length > 0 && (
        <div className="text-[12.5px] text-ink-2">
          <span className="font-semibold text-ink">{t('tune.shaketune.good_angles')}</span>{' '}
          {data.goodAngles.map(([a, b]) => t('tune.shaketune.range_deg', { from: a.toFixed(0), to: b.toFixed(0) })).join(', ')}
        </div>
      )}
      {motorSeries.length > 0 && data.motorFreqs.length > 0 && (
        <ChartFrame title={t('tune.shaketune.chart_motors')} legend={motorSeries.map((s) => ({ name: s.name, color: s.color, dash: s.dash }))}>
          <LineChart x={data.motorFreqs} series={motorSeries} vlines={data.motorFr != null ? [{ x: data.motorFr, color: 'var(--series-8)', label: `${data.motorFr.toFixed(1)} Hz` }] : []} xLabel={hz} xMax={motorXMax} height={200} />
        </ChartFrame>
      )}
      <MotorsTable data={data} />
    </>
  )
}

function MotorsTable({ data }: { data: VibrationsData }) {
  const motors = data.motors.filter((m) => m.name)
  if (!motors.length) return null
  const fields = [...new Set(motors.flatMap((m) => Object.keys(m.config)))]
  return (
    <div className="grid gap-1.5">
      <div className="-mx-2 overflow-x-auto">
        <table className="table text-[12.5px]">
          <thead>
            <tr>
              <th />
              {motors.map((m) => (
                <th key={m.name} className="text-right">
                  {m.name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {fields.map((f) => (
              <tr key={f}>
                <td className="font-mono text-[12px]">{f}</td>
                {motors.map((m) => (
                  <td key={m.name} className="num text-right">
                    {m.config[f] == null ? '—' : String(m.config[f])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {data.motorsDifferences && <div className="tone-warn rounded-lg px-3 py-2 text-[12.5px] text-ink">{t('tune.shaketune.motors_differ', { list: data.motorsDifferences })}</div>}
    </div>
  )
}

// ---------------------------------------------------------------- axes map

function AxesMapView({ data }: { data: AxesMapData }) {
  const detected = isValidAxesMap(data.axesMap) ? compactAxesMap(data.axesMap) : null
  const current = data.current ? compactAxesMap(data.current) : null
  const same = detected != null && current != null && detected === current
  const tone = data.quality?.status === 'error' ? 'tone-bad' : data.quality?.status === 'warning' ? 'tone-warn' : 'tone-good'
  return (
    <>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <div className="tile hot">
          <span className="section-label">{t('tune.shaketune.detected_axes_map')}</span>
          <span className="v num">{detected ?? (data.mapState === 'no_motion' ? t('motion.result.no_motion') : t('tune.shaketune.undetermined'))}</span>
        </div>
        <div className="tile">
          <span className="section-label">{t('tune.shaketune.current_axes_map')}</span>
          <span className="v num">{current ?? '—'}</span>
        </div>
        {data.gravity != null && <Stat label={t('tune.shaketune.gravity')} value={(data.gravity / 1000).toFixed(2)} unit="m/s²" />}
        {data.noise != null && <Stat label={t('tune.shaketune.noise')} value={fmtValue(data.noise)} unit="mm/s²" />}
      </div>
      {detected && current && (
        <div className={`${same ? 'tone-good' : 'tone-warn'} rounded-lg px-3 py-2 text-[12.5px] text-ink`}>
          {same ? t('tune.shaketune.axes_map_matches') : t('tune.shaketune.axes_map_differs', { value: detected })}
        </div>
      )}
      {data.quality && data.quality.messages.length > 0 && (
        <div className={`${tone} grid gap-0.5 rounded-lg px-3 py-2 text-[12.5px]`}>
          {data.quality.messages.map((m, i) => (
            <span key={i} className="text-ink">
              {m}
            </span>
          ))}
        </div>
      )}
      <div className="-mx-2 overflow-x-auto">
        <table className="table text-[12.5px]">
          <thead>
            <tr>
              <th>{t('tune.shaketune.col_move')}</th>
              <th className="text-right">{t('tune.shaketune.col_direction')}</th>
              <th className="text-right">{t('tune.shaketune.col_angle_error')}</th>
              <th className="text-right">{t('tune.shaketune.col_confidence')}</th>
            </tr>
          </thead>
          <tbody>
            {data.axes.map((a) => (
              <tr key={a.name}>
                <td>
                  {a.name}
                  {a.extrapolated && <span className="ml-1.5 text-ink-3">{t('tune.shaketune.extrapolated')}</span>}
                  {data.zFromGravity && a.name === 'Z' && <span className="ml-1.5 text-ink-3">{t('motion.result.from_gravity')}</span>}
                </td>
                <td className="num text-right">{a.direction ? a.direction.map((v) => v.toFixed(2)).join(', ') : '—'}</td>
                <td className="num text-right">{a.angleError != null ? `${a.angleError.toFixed(1)}°` : '—'}</td>
                <td className="num text-right">{a.confidence != null ? `${Math.round(a.confidence * 100)}%` : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {data.traces.length > 0 && (
        <div className="grid gap-3 lg:grid-cols-3">
          {data.traces.map((tr, i) => (
            <ChartFrame
              key={i}
              title={t('tune.shaketune.chart_move', { axis: ['X', 'Y', 'Z'][i] ?? String(i + 1) })}
              unit="mm/s²"
              legend={[
                { name: 'x', color: 'var(--series-1)' }, // i18n-ignore
                { name: 'y', color: 'var(--series-3)' }, // i18n-ignore
                { name: 'z', color: 'var(--series-4)' }, // i18n-ignore
              ]}
            >
              <TraceChart
                t={tr.t}
                lines={[
                  { name: 'x', color: 'var(--series-1)', y: tr.x }, // i18n-ignore
                  { name: 'y', color: 'var(--series-3)', y: tr.y }, // i18n-ignore
                  { name: 'z', color: 'var(--series-4)', y: tr.z }, // i18n-ignore
                ]}
              />
            </ChartFrame>
          ))}
        </div>
      )}
    </>
  )
}

// ---------------------------------------------------------------- static frequency

function StaticView({ data }: { data: StaticData }) {
  const s = data.spectrogram
  const spectro = useMemo(() => (s ? transpose(s.pdata) : null), [s])
  const peak = useMemo(() => (s ? rowMax(s.pdata) : []), [s])
  return (
    <>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        {data.freq != null && <Stat label={t('tune.shaketune.frequency')} value={data.freq.toFixed(1)} unit="Hz" hot />}
        {data.duration != null && <Stat label={t('tune.shaketune.duration')} value={String(Math.round(data.duration))} unit="s" />}
        {data.accelPerHz != null && <Stat label={t('tune.shaketune.accel_per_hz')} value={String(data.accelPerHz)} unit="mm/s²/Hz" />}
      </div>
      {s && spectro && (
        <>
          <ChartFrame title={t('tune.shaketune.chart_spectrogram')} unit={t('tune.shaketune.axis_time_freq')}>
            <Heatmap matrix={spectro} cols={s.freqs} rows={s.times} xLabel={hz} yLabel={secs} xMax={data.maxFreq ?? undefined} height={240} />
          </ChartFrame>
          <ChartFrame title={t('tune.shaketune.chart_peak_power')}>
            <LineChart x={s.freqs} series={[{ name: t('tune.shaketune.peak_power'), color: 'var(--series-7)', y: peak, fill: true }]} vlines={data.freq != null ? [{ x: data.freq, color: 'var(--series-8)' }] : []} xLabel={hz} xMax={data.maxFreq ?? undefined} height={180} />
          </ChartFrame>
        </>
      )}
    </>
  )
}
