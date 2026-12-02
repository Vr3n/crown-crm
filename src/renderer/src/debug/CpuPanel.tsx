import { useCallback, useEffect, useMemo, useState } from 'react'
import { AlertTriangle, Cpu, Download, Play, Search, Square } from 'lucide-react'
import { invoke } from '@tauri-apps/api/core'
import { formatMs } from './model'
import { heatColor } from './palette'
import {
  analyzeProfile,
  categoryShare,
  CATEGORY_COLOR,
  CATEGORY_LABEL,
  type CpuAnalysis,
  type CpuRecording,
  type CpuStatus,
  type FlameFrame,
  type FrameCategory,
  type SelfTimeRow
} from './cpu'

/**
 * The CPU pane.
 *
 * The rest of the debugger answers "what crossed a boundary". A 400ms block of
 * rendering crosses no boundary, so this pane samples the app window's own
 * JavaScript stack through WebView2's DevTools protocol. It owns the recording
 * lifecycle, the flame chart and the self-time table; the analysis in `cpu.ts`
 * is pure.
 */

/** 1ms is the useful default: 400 samples across a 400ms block. */
const INTERVAL_US = 1_000
const ROW_HEIGHT = 18
const MAX_DOM_FRAMES = 4_000
const MAX_TABLE_ROWS = 80

/**
 * Text on a flame bar. The bar colours come from semantic tokens, so the
 * readable ink is different per category rather than one hard-coded white.
 */
const FRAME_TEXT: Record<FrameCategory, string> = {
  js: 'var(--primary-foreground)',
  native: 'var(--background)',
  gc: 'var(--background)',
  idle: 'var(--foreground)',
  other: 'var(--background)'
}

type Phase = 'idle' | 'starting' | 'recording' | 'stopping' | 'ready'

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  return typeof error === 'string' ? error : 'The CPU profiler failed.'
}

function formatElapsed(ms: number): string {
  const total = Math.max(0, ms)
  if (total < 1000) return `${Math.round(total)} ms`
  const seconds = total / 1000
  if (seconds < 60) return `${seconds.toFixed(1)} s`
  return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`
}

function clockOf(ms: number): string {
  return new Date(ms).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  })
}

function percentOf(part: number, total: number): string {
  if (total <= 0) return '0%'
  const value = (part / total) * 100
  return value >= 10 ? `${Math.round(value)}%` : `${value.toFixed(1)}%`
}

/** A tiny segmented control, matching the debugger's filled selected state. */
function Segment({
  active,
  onClick,
  children
}: {
  active: boolean
  onClick: () => void
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={`px-2 py-0.5 text-[0.625rem] transition-colors ${
        active
          ? 'bg-primary font-medium text-primary-foreground'
          : 'bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground'
      }`}
    >
      {children}
    </button>
  )
}

function SummaryCell({
  label,
  value,
  hint
}: {
  label: string
  value: string
  hint?: string
}): React.JSX.Element {
  return (
    <div className="border-r border-border bg-card px-3 py-2 last:border-r-0">
      <div className="font-mono text-[0.625rem] uppercase tracking-[0.12em] text-muted-foreground">
        {label}
      </div>
      <div className="mt-0.5 font-mono text-[1.05rem] tabular-nums text-foreground">{value}</div>
      {hint && <div className="font-mono text-[0.5625rem] text-muted-foreground">{hint}</div>}
    </div>
  )
}

function CategoryBar({ analysis }: { analysis: CpuAnalysis }): React.JSX.Element {
  const parts = categoryShare(analysis)
  return (
    <div className="flex h-2 w-full overflow-hidden bg-muted" aria-hidden="true">
      {parts.map((part) => (
        <div
          key={part.category}
          className="h-full"
          style={{ width: `${part.share * 100}%`, backgroundColor: CATEGORY_COLOR[part.category] }}
          title={`${CATEGORY_LABEL[part.category]} ${percentOf(part.ms, analysis.durationMs)}`}
        />
      ))}
    </div>
  )
}

function EmptyState({ onStart }: { onStart: () => void }): React.JSX.Element {
  return (
    <div className="mx-auto flex max-w-[38rem] flex-col items-start px-6 py-14">
      <span className="flex size-11 items-center justify-center border border-border bg-card">
        <Cpu className="size-5 text-primary" strokeWidth={1.5} />
      </span>
      <h2 className="mt-6 text-[1.05rem] font-semibold tracking-tight">Sample the main thread</h2>
      <p className="mt-2 max-w-[46ch] text-[0.8125rem] leading-relaxed text-muted-foreground">
        The data-flow view shows calls that cross a boundary. This samples the JavaScript stack in
        the app window, so rendering, layout and paint — work with no RPC under it — show up here.
      </p>

      <ol className="mt-7 w-full divide-y divide-border border-y border-border">
        {[
          ['Start the sampler', 'Sampling happens in the app window. This window stays responsive.'],
          ['Open the slow screen', 'Navigate, type, or open the dialog that feels slow, and let it settle.'],
          ['Stop and read the chart', 'Width is time, depth is the stack. The table sorts every function by its own cost.']
        ].map(([title, body], index) => (
          <li key={title} className="flex gap-4 py-3">
            <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center border border-border font-mono text-[0.5625rem] text-muted-foreground">
              {index + 1}
            </span>
            <div>
              <div className="text-[0.78125rem] font-medium">{title}</div>
              <div className="text-[0.71875rem] leading-relaxed text-muted-foreground">{body}</div>
            </div>
          </li>
        ))}
      </ol>

      <button
        type="button"
        onClick={onStart}
        className="mt-7 flex items-center gap-2 bg-primary px-3 py-1.5 text-[0.75rem] font-medium text-primary-foreground transition-opacity hover:opacity-90"
      >
        <Play className="size-3.5" strokeWidth={2} />
        Start sampling
      </button>
      <p className="mt-3 font-mono text-[0.625rem] text-muted-foreground">
        1 ms samples · saved to the logs folder for the agent tools
      </p>
    </div>
  )
}

function RecordingState({
  startedAt,
  now
}: {
  startedAt: number | null
  now: number
}): React.JSX.Element {
  const elapsed = startedAt === null ? 0 : now - startedAt
  return (
    <div className="mx-auto flex max-w-[38rem] flex-col items-start px-6 py-14">
      <div className="flex items-center gap-2 font-mono text-[0.625rem] uppercase tracking-[0.16em] text-muted-foreground">
        <span className="size-1.5 bg-destructive motion-safe:animate-pulse" aria-hidden="true" />
        Recording the app window
      </div>
      <div className="mt-3 font-mono text-[2.6rem] leading-none tabular-nums tracking-tight">
        {formatElapsed(elapsed)}
      </div>
      <p className="mt-4 max-w-[44ch] text-[0.8125rem] leading-relaxed text-muted-foreground">
        Use the app window now. Open the screen that feels slow and let it finish rendering, then
        press Stop. Anything you do here is not sampled.
      </p>
      <p className="mt-6 font-mono text-[0.625rem] text-muted-foreground">
        1 ms interval · {elapsed > 40_000 ? 'a long recording gets noisy, stop when the screen settles' : 'stop when the screen has settled'}
      </p>
    </div>
  )
}

function FlameChart({
  analysis,
  frames,
  selectedKey
}: {
  analysis: CpuAnalysis
  frames: FlameFrame[]
  selectedKey: string | null
}): React.JSX.Element {
  const height = Math.max(analysis.maxDepth * ROW_HEIGHT, 96)
  const duration = Math.max(analysis.durationMs, 0.0001)

  return (
    <div className="relative min-h-0 flex-1 overflow-auto bg-card">
      <div
        className="relative min-w-full"
        style={{ height }}
        role="img"
        aria-label={`Flame chart: ${frames.length} frames over ${formatMs(analysis.durationMs)}`}
      >
        {frames.map((frame, index) => {
          const left = (frame.startMs / duration) * 100
          const width = (frame.durationMs / duration) * 100
          const dimmed = selectedKey !== null && frame.key !== selectedKey
          return (
            <div
              key={`${frame.nodeId}-${index}`}
              className="absolute overflow-hidden border-r border-background/60"
              style={{
                left: `${left}%`,
                width: `${Math.max(width, 0.02)}%`,
                top: frame.depth * ROW_HEIGHT,
                height: ROW_HEIGHT - 2,
                backgroundColor: CATEGORY_COLOR[frame.category],
                opacity: dimmed ? 0.3 : 1
              }}
              title={`${frame.name} · ${formatMs(frame.durationMs)}${
                frame.url ? `\n${frame.url}${frame.line ? `:${frame.line}` : ''}` : ''
              }`}
            >
              {width > 3.5 && (
                <span
                  className="pointer-events-none block truncate px-1 font-mono text-[0.5625rem] leading-[16px]"
                  style={{ color: FRAME_TEXT[frame.category] }}
                >
                  {frame.name}
                </span>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

function TimeRuler({ duration }: { duration: number }): React.JSX.Element {
  const steps = [0, 0.25, 0.5, 0.75, 1]
  return (
    <div className="relative h-5 shrink-0 border-b border-border bg-card">
      {steps.map((step, index) => (
        <span
          key={step}
          className="absolute top-1 font-mono text-[0.5625rem] tabular-nums text-muted-foreground"
          style={{
            left: `${step * 100}%`,
            transform:
              index === 0
                ? undefined
                : index === steps.length - 1
                  ? 'translateX(-100%)'
                  : 'translateX(-50%)'
          }}
        >
          {formatMs(duration * step)}
        </span>
      ))}
    </div>
  )
}

function SelfTimeTable({
  rows,
  total,
  selectedKey,
  filter,
  sort,
  onFilter,
  onSort,
  onSelect
}: {
  rows: SelfTimeRow[]
  total: number
  selectedKey: string | null
  filter: string
  sort: 'self' | 'total'
  onFilter: (value: string) => void
  onSort: (value: 'self' | 'total') => void
  onSelect: (key: string | null) => void
}): React.JSX.Element {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
        <div className="relative min-w-0 flex-1">
          <Search
            className="pointer-events-none absolute left-2 top-1.5 size-3 text-muted-foreground"
            strokeWidth={1.75}
          />
          <input
            value={filter}
            onChange={(event) => onFilter(event.target.value)}
            placeholder="Filter by function or file"
            aria-label="Filter profile functions"
            className="h-6 w-full border border-border bg-background pl-7 pr-2 font-mono text-[0.625rem] outline-none placeholder:text-muted-foreground/70 focus:border-rule-strong"
          />
        </div>
        <div className="flex items-center gap-px bg-border" role="group" aria-label="Sort by">
          <Segment active={sort === 'self'} onClick={() => onSort('self')}>
            Self
          </Segment>
          <Segment active={sort === 'total'} onClick={() => onSort('total')}>
            Total
          </Segment>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        <table role="grid" aria-label="Functions by cost" className="w-full table-fixed">
          <thead className="sticky top-0 z-10 bg-card">
            <tr className="border-b border-border text-left font-mono text-[0.5625rem] uppercase tracking-[0.1em] text-muted-foreground">
              <th className="px-3 py-1.5 font-normal">Function</th>
              <th className="w-[4.6rem] px-2 py-1.5 text-right font-normal">Self</th>
              <th className="w-[4.6rem] px-2 py-1.5 text-right font-normal">Total</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const selected = row.key === selectedKey
              return (
                <tr
                  key={row.key}
                  tabIndex={0}
                  aria-selected={selected}
                  onClick={() => onSelect(selected ? null : row.key)}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter' && event.key !== ' ') return
                    event.preventDefault()
                    onSelect(selected ? null : row.key)
                  }}
                  className={`cursor-pointer border-b border-border/60 outline-none transition-colors focus-visible:bg-muted ${
                    selected ? 'bg-muted' : 'hover:bg-muted/50'
                  }`}
                >
                  <td className="min-w-0 px-3 py-1.5">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span
                        className="size-1.5 shrink-0"
                        style={{ backgroundColor: CATEGORY_COLOR[row.category] }}
                        aria-hidden="true"
                      />
                      <span className="truncate font-mono text-[0.6875rem] text-foreground">
                        {row.name}
                      </span>
                    </div>
                    {row.url && (
                      <div className="truncate pl-3 font-mono text-[0.5625rem] text-muted-foreground">
                        {row.url}
                        {row.line ? `:${row.line}` : ''}
                      </div>
                    )}
                  </td>
                  <td
                    className="px-2 py-1.5 text-right font-mono text-[0.65625rem] tabular-nums"
                    style={{ color: heatColor(row.selfMs) }}
                  >
                    {formatMs(row.selfMs)}
                  </td>
                  <td className="px-2 py-1.5 text-right font-mono text-[0.65625rem] tabular-nums text-muted-foreground">
                    {formatMs(row.totalMs)}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
        {rows.length === 0 && (
          <p className="px-3 py-6 text-[0.75rem] text-muted-foreground">
            No function is visible. Clear the filter or turn a category back on.
          </p>
        )}
      </div>
      {total > rows.length && (
        <div className="shrink-0 border-t border-border px-3 py-1 font-mono text-[0.5625rem] text-muted-foreground">
          Showing the top {rows.length} of {total} functions.
        </div>
      )}
    </div>
  )
}

function Report({
  recording,
  analysis,
  selectedKey,
  hidden,
  onToggleCategory,
  onSelect
}: {
  recording: CpuRecording
  analysis: CpuAnalysis
  selectedKey: string | null
  hidden: Set<FrameCategory>
  onToggleCategory: (category: FrameCategory) => void
  onSelect: (key: string | null) => void
}): React.JSX.Element {
  const [filter, setFilter] = useState('')
  const [sort, setSort] = useState<'self' | 'total'>('self')

  const visibleFrames = useMemo(() => {
    if (analysis.frames.length === 0) return []
    // One thousandth of the recording is narrower than a pixel on a normal
    // window; drawing it produces a smear rather than information.
    const minimum = analysis.durationMs * 0.0008
    const visible = analysis.frames.filter(
      (frame) => !hidden.has(frame.category) && frame.durationMs >= minimum
    )
    if (visible.length <= MAX_DOM_FRAMES) return visible
    return [...visible]
      .sort((a, b) => b.durationMs - a.durationMs)
      .slice(0, MAX_DOM_FRAMES)
      .sort((a, b) => a.startMs - b.startMs || a.depth - b.depth)
  }, [analysis, hidden])

  const { rows, matchedCount } = useMemo(() => {
    const needle = filter.trim().toLowerCase()
    const matched = needle
      ? analysis.rows.filter(
          (row) =>
            row.name.toLowerCase().includes(needle) || row.url.toLowerCase().includes(needle)
        )
      : analysis.rows
    const visible = matched.filter((row) => !hidden.has(row.category))
    const sorted = [...visible].sort((a, b) =>
      sort === 'self' ? b.selfMs - a.selfMs : b.totalMs - a.totalMs
    )
    return { rows: sorted.slice(0, MAX_TABLE_ROWS), matchedCount: sorted.length }
  }, [analysis, filter, sort, hidden])

  const top = analysis.top
  const topShare = top ? percentOf(top.selfMs, analysis.durationMs) : null

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="grid shrink-0 grid-cols-2 border-b border-border sm:grid-cols-3 xl:grid-cols-6">
        <SummaryCell
          label="Recorded"
          value={formatMs(analysis.durationMs)}
          hint={`${clockOf(recording.startedAt)} · @ ${recording.samplingIntervalUs / 1000} ms`}
        />
        <SummaryCell
          label="JavaScript"
          value={formatMs(analysis.categories.jsMs)}
          hint={percentOf(analysis.categories.jsMs, analysis.durationMs)}
        />
        <SummaryCell
          label="Native"
          value={formatMs(analysis.categories.nativeMs)}
          hint={percentOf(analysis.categories.nativeMs, analysis.durationMs)}
        />
        <SummaryCell
          label="GC"
          value={formatMs(analysis.categories.gcMs)}
          hint={percentOf(analysis.categories.gcMs, analysis.durationMs)}
        />
        <SummaryCell
          label="Idle"
          value={formatMs(analysis.categories.idleMs)}
          hint={percentOf(analysis.categories.idleMs, analysis.durationMs)}
        />
        <SummaryCell
          label="Samples"
          value={analysis.sampleCount.toLocaleString()}
          hint={`${analysis.frames.length.toLocaleString()} frames`}
        />
      </div>

      <div className="shrink-0 px-3 pt-2">
        <CategoryBar analysis={analysis} />
        <div className="flex flex-wrap items-center gap-3 py-2">
          {(['js', 'native', 'gc', 'idle', 'other'] as const).map((category) => {
            const off = hidden.has(category)
            return (
              <button
                key={category}
                type="button"
                aria-pressed={!off}
                onClick={() => onToggleCategory(category)}
                className={`flex items-center gap-1.5 font-mono text-[0.5625rem] transition-opacity ${
                  off ? 'opacity-40' : 'opacity-100'
                }`}
              >
                <span
                  className="size-2"
                  style={{ backgroundColor: CATEGORY_COLOR[category] }}
                  aria-hidden="true"
                />
                <span className="text-muted-foreground">{CATEGORY_LABEL[category]}</span>
              </button>
            )
          })}
          {top && (
            <span className="ml-auto min-w-0 truncate text-[0.6875rem] text-muted-foreground">
              Most self time: <span className="font-medium text-foreground">{top.name}</span> ·{' '}
              {topShare}
            </span>
          )}
        </div>
      </div>

      <div className="flex min-h-0 flex-1 border-t border-border">
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex h-7 shrink-0 items-center gap-2 border-b border-border bg-card px-3">
            <span className="font-mono text-[0.5625rem] uppercase tracking-[0.12em] text-muted-foreground">
              Flame chart
            </span>
            <span className="font-mono text-[0.5625rem] text-muted-foreground">
              width = time · depth = stack
            </span>
            {visibleFrames.length === 0 && (
              <span className="ml-auto font-mono text-[0.5625rem] text-muted-foreground">
                nothing visible · turn a category back on
              </span>
            )}
          </div>
          <TimeRuler duration={analysis.durationMs} />
          <FlameChart analysis={analysis} frames={visibleFrames} selectedKey={selectedKey} />
        </div>

        <div className="flex w-[27rem] shrink-0 flex-col border-l border-border">
          <div className="flex h-7 shrink-0 items-center justify-between border-b border-border bg-card px-3">
            <span className="font-mono text-[0.5625rem] uppercase tracking-[0.12em] text-muted-foreground">
              By function
            </span>
            {selectedKey && (
              <button
                type="button"
                onClick={() => onSelect(null)}
                className="font-mono text-[0.5625rem] text-muted-foreground hover:text-foreground"
              >
                clear selection
              </button>
            )}
          </div>
          <SelfTimeTable
            rows={rows}
            total={matchedCount}
            selectedKey={selectedKey}
            filter={filter}
            sort={sort}
            onFilter={setFilter}
            onSort={setSort}
            onSelect={onSelect}
          />
        </div>
      </div>

      {analysis.truncated && (
        <div className="shrink-0 border-t border-border bg-muted/40 px-3 py-1 font-mono text-[0.5625rem] text-muted-foreground">
          This recording hit the analysis cap. Narrow it to the slow screen for a complete profile.
        </div>
      )}
    </div>
  )
}

export function CpuPanel(): React.JSX.Element {
  const [phase, setPhase] = useState<Phase>('idle')
  const [recording, setRecording] = useState<CpuRecording | null>(null)
  const [startedAt, setStartedAt] = useState<number | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [error, setError] = useState<string | null>(null)
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [hidden, setHidden] = useState<Set<FrameCategory>>(() => new Set(['idle']))
  const [exported, setExported] = useState<string | null>(null)
  const [exportError, setExportError] = useState<string | null>(null)
  const [exporting, setExporting] = useState(false)

  // A window opened mid-recording should reflect that, not offer a second start.
  useEffect(() => {
    let cancelled = false
    void invoke<CpuStatus>('debug_cpu_status')
      .then((status) => {
        if (cancelled || !status || !status.recording) return
        setPhase('recording')
        setStartedAt(status.startedAt)
      })
      .catch(() => {
        // A host without the command is simply not recording.
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (phase !== 'recording') return
    const timer = setInterval(() => setNow(Date.now()), 100)
    return () => clearInterval(timer)
  }, [phase])

  const analysis = useMemo(() => analyzeProfile(recording?.profile), [recording])

  const start = useCallback(async () => {
    setError(null)
    setExportError(null)
    setExported(null)
    setPhase('starting')
    try {
      const status = await invoke<CpuStatus>('debug_cpu_start', {
        samplingIntervalUs: INTERVAL_US
      })
      const started = status?.startedAt ?? Date.now()
      setStartedAt(started)
      setNow(Date.now())
      setRecording(null)
      setSelectedKey(null)
      setPhase('recording')
    } catch (err) {
      setError(messageOf(err))
      setPhase('idle')
    }
  }, [])

  const stop = useCallback(async () => {
    setError(null)
    setPhase('stopping')
    try {
      const next = await invoke<CpuRecording>('debug_cpu_stop')
      if (!next || !next.profile) throw new Error('The profiler returned no profile.')
      setRecording(next)
      setStartedAt(null)
      setSelectedKey(null)
      setPhase('ready')
    } catch (err) {
      setError(messageOf(err))
      // A failed stop usually means V8 is still recording, so offer Stop again.
      setPhase('recording')
    }
  }, [])

  const exportProfile = useCallback(async () => {
    setExportError(null)
    setExporting(true)
    try {
      const path = await invoke<string | null>('debug_export_profile')
      if (path) setExported(path.split(/[\\/]/).pop() ?? path)
    } catch (err) {
      setExportError(messageOf(err))
    } finally {
      setExporting(false)
    }
  }, [])

  const toggleCategory = useCallback((category: FrameCategory) => {
    setHidden((current) => {
      const next = new Set(current)
      if (next.has(category)) next.delete(category)
      else next.add(category)
      return next
    })
  }, [])

  const busy = phase === 'starting' || phase === 'stopping'
  const isRecording = phase === 'recording'
  const savedName = recording?.savedTo
    ? (recording.savedTo.split(/[\\/]/).pop() ?? recording.savedTo)
    : null

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-11 shrink-0 items-center gap-3 border-b border-border bg-card px-4">
        {isRecording ? (
          <button
            type="button"
            onClick={() => void stop()}
            className="flex items-center gap-2 bg-destructive px-3 py-1 text-[0.6875rem] font-medium text-white transition-opacity hover:opacity-90"
          >
            <Square className="size-3 fill-current" strokeWidth={0} />
            Stop
          </button>
        ) : (
          <button
            type="button"
            onClick={() => void start()}
            disabled={busy}
            className="flex items-center gap-2 bg-primary px-3 py-1 text-[0.6875rem] font-medium text-primary-foreground transition-opacity enabled:hover:opacity-90 disabled:opacity-50"
          >
            <Play className="size-3 fill-current" strokeWidth={0} />
            {busy ? 'Working…' : 'Start'}
          </button>
        )}

        <span className="font-mono text-[0.625rem] text-muted-foreground">
          {isRecording
            ? `${formatElapsed(startedAt === null ? 0 : now - startedAt)} recorded`
            : '1 ms samples'}
        </span>

        {error && (
          <span
            role="alert"
            className="flex min-w-0 items-center gap-1.5 truncate text-[0.625rem] text-destructive"
          >
            <AlertTriangle className="size-3 shrink-0" strokeWidth={1.75} />
            {error}
          </span>
        )}
        {exportError && !error && (
          <span role="alert" className="truncate text-[0.625rem] text-destructive">
            {exportError}
          </span>
        )}
        {exported && !error && (
          <span className="max-w-[15rem] truncate text-[0.625rem] text-success">
            Exported {exported}
          </span>
        )}

        <button
          type="button"
          disabled={!recording || phase !== 'ready' || exporting}
          onClick={() => void exportProfile()}
          aria-label="Export this CPU profile"
          className="ml-auto flex h-7 items-center gap-1.5 border border-border px-2 text-[0.6875rem] text-muted-foreground transition-colors enabled:hover:border-rule-strong enabled:hover:text-foreground disabled:opacity-40"
        >
          <Download className="size-3.5" strokeWidth={1.75} />
          {exporting ? 'Saving…' : 'Export'}
        </button>
        {!exported && !error && savedName && (
          <span
            title={recording?.savedTo}
            className="max-w-[16rem] truncate text-[0.625rem] text-muted-foreground"
          >
            Saved {savedName}
          </span>
        )}
      </div>

      {isRecording || phase === 'starting' ? (
        <div className="flex min-h-0 flex-1 overflow-auto">
          {isRecording ? (
            <RecordingState startedAt={startedAt} now={now} />
          ) : (
            <div className="mx-auto px-6 py-14 font-mono text-[0.75rem] text-muted-foreground">
              Starting the sampler…
            </div>
          )}
        </div>
      ) : recording ? (
        <Report
          recording={recording}
          analysis={analysis}
          selectedKey={selectedKey}
          hidden={hidden}
          onToggleCategory={toggleCategory}
          onSelect={setSelectedKey}
        />
      ) : phase === 'stopping' ? (
        <div className="mx-auto px-6 py-14 font-mono text-[0.75rem] text-muted-foreground">
          Reading the samples…
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 overflow-auto">
          <EmptyState onStart={() => void start()} />
        </div>
      )}
    </div>
  )
}
