// Tune → Motion (mockup C): a dark instrument panel with the accelerometer live, the tool rail and the inspector, and
// a Shake&Tune result opened under it. Tune's Motion tab renders it.
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Download, Trash2, X } from 'lucide-react'
import { confirm, Spinner } from '../../ui'
import { attempt } from '../../toast'
import { send } from '../../control/common'
import { useObject, usePrinter } from '../../../state/printer'
import { fmtDateTime } from '../bed-soak-format'
import { Banner, usePrinterFlags } from '../common'
import { ShakeTuneResultView } from '../ShakeTuneResults'
import { holdCommand, parseResultFilename, resultTool, shakeTuneStatus, type ShakeTuneTool } from '../shaketune'
import { useLiveAccel } from './useLiveAccel'
import { FrameLoop } from './frame-loop'
import { Scope, type HudSource } from './Scope'
import { TOOL_ICONS, ToolRail, toolName } from './ToolRail'
import { defaultOptions, LiveInspector, ToolInspector, type HoldControl, type ToolOptions } from './Inspector'
import { holdBlock, holdRange, isMotionTool, sweeps, type MotionTool } from './motion-tools'
import { measurementText, useRunProgress, type RunPlan } from './run-progress'
import { deleteResult, resultUrl, useResult } from './results'
import { TuneCamera } from '../TuneCamera'
import './motion.css'
import { t, type MessageKey } from '../../../i18n'

export function MotionPanel() {
  const status = shakeTuneStatus(useObject('vo_shaketune'))
  const flags = usePrinterFlags()
  // Only the state: the rest of the job (its progress, its time) changes all print long.
  const jobState = usePrinter((s) => s.status.print_stats?.state as string | undefined)
  const [starting, setStarting] = useState(false)
  const holding = !!status.hold || starting
  const live = useLiveAccel({ printing: flags.printing, holding })
  const loop = useMemo(() => new FrameLoop(), [])
  useEffect(() => {
    loop.start()
    return () => loop.stop()
  }, [loop])

  const settings = usePrinter((s) => s.settings)
  const rt = settings.resonance_tester as Record<string, unknown> | undefined
  const chip = typeof rt?.accel_chip === 'string' ? rt.accel_chip : null
  const [tool, setTool] = useState<MotionTool>('live')
  const [opened, setOpened] = useState<string | null>(null)
  const defaults = useMemo(() => defaultOptions(rt), [rt])
  const [options, setOptions] = useState<ToolOptions>(defaults)
  // Klipper's settings can arrive after the panel opens. Sweep fields still at a default then follow the printer's.
  const shownDefaults = useRef(defaults)
  useEffect(() => {
    const was = shownDefaults.current
    shownDefaults.current = defaults
    if (was === defaults) return
    setOptions((o) => ({
      ...o,
      freqStart: o.freqStart === was.freqStart ? defaults.freqStart : o.freqStart,
      freqEnd: o.freqEnd === was.freqEnd ? defaults.freqEnd : o.freqEnd,
      accelPerHz: o.accelPerHz === was.accelPerHz ? defaults.accelPerHz : o.accelPerHz,
    }))
  }, [defaults])
  const [plan, setPlan] = useState<RunPlan | null>(null)
  const progress = useRunProgress(status, live.data, plan)
  const running = status.active && status.tool ? status.tool : null

  // ---- hold ----
  const range = holdRange(rt?.max_freq)
  const [holdAxis, setHoldAxis] = useState<'x' | 'y'>('x')
  const [holdFreq, setHoldFreq] = useState(42)
  const paused = jobState === 'paused'
  const block = holdBlock({ printing: flags.printing && !paused, paused, busy: flags.busy && !holding, running: !!running, homed: flags.homed, streaming: live.state === 'streaming' })
  const lastSent = useRef(0)
  const pendingSend = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const sendTarget = (axis: 'x' | 'y', freq: number) => {
    // The slider moves the hold at most ten times a second; the last position is always sent.
    clearTimeout(pendingSend.current)
    const wait = 100 - (Date.now() - lastSent.current)
    const go = () => {
      lastSent.current = Date.now()
      live.hold(axis, freq)
    }
    if (wait <= 0) go()
    else pendingSend.current = setTimeout(go, wait)
  }
  const hold: HoldControl = {
    axis: holdAxis,
    freq: holdFreq,
    min: range.min,
    max: range.max,
    holding,
    remaining: status.hold?.remaining ?? null,
    block,
    setAxis: (a) => {
      setHoldAxis(a)
      if (holding) sendTarget(a, holdFreq)
    },
    setFreq: (f) => {
      setHoldFreq(f)
      if (holding) sendTarget(holdAxis, f)
    },
    start: async () => {
      const axis = holdAxis.toUpperCase()
      const ok = await confirm({
        title: t('motion.live.hold_title', { axis }),
        body: (
          <div className="grid gap-2">
            <p className="m-0 font-semibold text-ink">{t('motion.tool_options.confirm_empty')}</p>
            <p className="m-0">{t('motion.live.hold_body', { axis, freq: holdFreq.toFixed(1) })}</p>
          </div>
        ),
        confirm: t('motion.live.hold'),
      })
      if (!ok || !live.hold(holdAxis, holdFreq)) return
      setStarting(true)
      // The command runs until the hold ends; Moonraker answers then.
      send(holdCommand(holdAxis, holdFreq)).finally(() => setStarting(false))
    },
    stop: () => {
      clearTimeout(pendingSend.current)
      live.stopHold()
    },
  }
  useEffect(() => () => clearTimeout(pendingSend.current), [])

  // ---- what the scope tracks ----
  const sweeping = !!running && sweeps(running) && status.phase !== 'analyzing'
  live.data.holdAxis = holding ? (status.hold?.axis ?? holdAxis) : null
  live.data.trackResponse = sweeping || holding
  const tracking = sweeping || holding
  const wasTracking = useRef(false)
  useEffect(() => {
    // A run or hold starts its response afresh, and its end clears it; the result replaces it.
    if (tracking !== wasTracking.current) live.data.clearResponse()
    wasTracking.current = tracking
  }, [tracking, live.data])

  // ---- a run that starts shows its tool; one that ends with a result opens it ----
  useEffect(() => {
    if (running && isMotionTool(running)) setTool(running)
  }, [running])
  // A run started while the live view was paused streams it again, as vo-status does for a viewer still connected.
  const resumeLive = live.resume
  useEffect(() => {
    if (running && live.state === 'idle') resumeLive()
  }, [running, live.state, resumeLive])
  const seen = useRef<string | null | undefined>(undefined)
  const scrollTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => {
    const last = status.lastResult
    if (seen.current === undefined) {
      seen.current = last
      return
    }
    if (last && last !== seen.current && !status.active) {
      const tl = resultTool(last)
      if (tl && isMotionTool(tl)) setTool(tl)
      setOpened(last)
      clearTimeout(scrollTimer.current)
      scrollTimer.current = setTimeout(() => document.getElementById('motion-result')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 300)
    }
    seen.current = last
  }, [status.lastResult, status.active])
  useEffect(() => () => clearTimeout(scrollTimer.current), [])

  // A tool shows its newest result the first time it's picked.
  const autoOpened = useRef(new Set<string>())
  const openNewest = useCallback((id: MotionTool, path: string) => {
    if (autoOpened.current.has(id)) return
    autoOpened.current.add(id)
    setOpened((o) => o ?? path)
  }, [])

  const closeResult = useCallback(() => setOpened(null), [])

  const select = (id: MotionTool) => {
    setTool(id)
    setOpened((o) => (id === 'live' ? null : o && resultTool(o) === id ? o : null))
  }

  // ---- labels ----
  const state = live.state
  const streaming = state === 'streaming'
  let tag = t('motion.mode.live')
  let tagMuted = false
  if (!streaming) {
    tag = t(`motion.mode.${state === 'hidden' ? 'connecting' : state}` as MessageKey)
    tagMuted = true
  } else if (running) tag = status.phase === 'analyzing' ? t('motion.mode.analyzing') : running === 'input_shaper' ? t('motion.mode.calibrating') : t('motion.mode.measuring')
  else if (holding) tag = t('motion.mode.holding')
  else if (live.tap?.state === 'armed' || live.tap?.state === 'recording') tag = t('motion.mode.tap')

  let hud: HudSource = { label: t('motion.scope.strongest'), freq: 'peak' }
  if (sweeping && progress?.freq != null) {
    const m = progress.measurement
    hud = { label: m?.kind === 'axis' || m?.kind === 'belt' ? measurementText(m) : t('motion.mode.measuring'), freq: 'excitation' }
  }
  else if (holding) hud = { label: t('motion.scope.holding', { axis: (status.hold?.axis ?? holdAxis).toUpperCase() }), freq: status.hold?.freq ?? holdFreq }

  const strongest = live.peaks.reduce<(typeof live.peaks)[number] | null>((b, p) => (!b || p.power > b.power ? p : b), null)
  const liveValue = !streaming ? tag : holding ? t('motion.scope.holding_at', { axis: holdAxis.toUpperCase(), freq: (status.hold?.freq ?? holdFreq).toFixed(1) }) : strongest ? t('motion.rail.strongest', { freq: strongest.freq.toFixed(1), axis: strongest.axis.toUpperCase() }) : '—'
  const railRunning = running && isMotionTool(running) && progress ? { tool: running, text: [progress.what, progress.detail].filter(Boolean).join(' · ') } : null

  const veil = streaming || state === 'hidden' ? null : <Veil state={state} reason={live.reason} onResume={live.resume} />
  const runBlock = flags.printing ? t('motion.block.printing') : running ? t('motion.block.running') : flags.busy ? t('motion.block.busy') : null

  return (
    <div className="grid min-w-0 gap-3.5">
      <div className="motion dark">
        <ToolRail tool={tool} onSelect={select} live={liveValue} running={railRunning} />
        <Scope live={live} loop={loop} tag={tag} tagMuted={tagMuted} chip={chip} hud={hud} fmax={200} showResponse={tracking} veil={veil} />
        <div className="motion-insp">
          <TuneCamera />
          {tool === 'live' ? (
            <LiveInspector live={live} loop={loop} hold={hold} tapBlock={!streaming ? t('motion.block.offline') : holding || running ? t('motion.block.running') : null} opened={opened} onOpen={setOpened} />
          ) : (
            <ToolInspector
              tool={tool}
              status={status}
              progress={progress}
              options={options}
              defaults={defaults}
              setOptions={setOptions}
              block={runBlock}
              homed={flags.homed}
              opened={opened}
              onOpen={setOpened}
              onNewest={openNewest}
              onRun={setPlan}
            />
          )}
        </div>
      </div>
      {opened && <OpenedResult path={opened} busy={flags.busy || flags.printing || status.active} onClose={closeResult} />}
    </div>
  )
}

function Veil({ state, reason, onResume }: { state: string; reason: string | null; onResume: () => boolean }) {
  if (state === 'connecting' || state === 'offline')
    return (
      <div>
        <Spinner size={18} />
        <span className="t">{state === 'offline' ? t('motion.veil.reconnecting') : t('motion.veil.connecting')}</span>
      </div>
    )
  if (state === 'idle')
    return (
      <div>
        <span className="t">{t('motion.veil.paused')}</span>
        <button type="button" className="btn btn-primary" onClick={onResume}>
          {t('motion.veil.resume')}
        </button>
      </div>
    )
  if (state === 'printing')
    return (
      <div>
        <span className="t">{t('motion.veil.printing')}</span>
        {reason && <span className="r">{reason}</span>}
      </div>
    )
  return (
    <div>
      <span className="t">{t('motion.veil.unavailable')}</span>
      {reason && <span className="r">{reason}</span>}
    </div>
  )
}

/** The opened result, which renders again only when its own props change, not with every live update above it. */
const OpenedResult = memo(function OpenedResult({ path, busy, onClose }: { path: string; busy: boolean; onClose: () => void }) {
  const state = useResult(path)
  const tool = (state?.result?.tool ?? resultTool(path)) as ShakeTuneTool | null
  const filename = path.split('/').pop() ?? path
  const { time, label } = parseResultFilename(filename)
  const remove = async () => {
    if (await confirm({ title: t('tune.shaketune.delete_title'), body: t('tune.shaketune.delete_body', { name: filename }), confirm: t('common.delete'), danger: true })) {
      await attempt(() => deleteResult(path))
      onClose()
    }
  }
  const title = tool ? (isMotionTool(tool) ? toolName(tool) : t(`tune.shaketune.tool.${tool}` as MessageKey)) : ''
  return (
    <section id="motion-result" className="card motion-fade scroll-mt-4">
      <div className="card-title">
        {tool && (isMotionTool(tool) ? TOOL_ICONS[tool] : tool === 'static_freq' ? TOOL_ICONS.live : null)}
        {label ? t('motion.result.title', { tool: title, label }) : title}
        <span className="aside flex items-center gap-1">
          {time != null && <span className="mr-1">{fmtDateTime(time / 1000)}</span>}
          <a className="iconbtn" href={resultUrl(path)} download={filename} title={t('tune.shared.download')} aria-label={t('tune.shaketune.download_named', { name: filename })}>
            <Download size={16} />
          </a>
          <button type="button" className="iconbtn" title={t('common.delete')} aria-label={t('tune.shaketune.delete_named', { name: filename })} onClick={remove}>
            <Trash2 size={16} />
          </button>
          <button type="button" className="iconbtn" title={t('common.close')} aria-label={t('common.close')} onClick={onClose}>
            <X size={16} />
          </button>
        </span>
      </div>
      {!state ? <Spinner /> : state.error ? <Banner>{state.error}</Banner> : state.result ? <ShakeTuneResultView result={state.result} busy={busy} /> : null}
    </section>
  )
})
