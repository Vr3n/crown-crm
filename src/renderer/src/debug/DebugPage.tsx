import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Database,
  Download,
  Pause,
  Pin,
  Play,
  Trash2,
  X
} from 'lucide-react'
import { invoke } from '@tauri-apps/api/core'
import { getCurrentWindow } from '@tauri-apps/api/window'
import {
  buildTree,
  diffSpans,
  flattenTree,
  formatClock,
  formatMs,
  formatMsDelta,
  formatPercentDelta,
  preview,
  statementsOf,
  summarizeTraces,
  groupTraces,
  waterfall,
  type CallGroup,
  type CacheEvent,
  type SpanDiffRow,
  type SpanNode,
  type SpanRecord,
  type TraceSummary
} from './model'
import { groupColor, heatColor, spanColor, HEAT_BANDS } from './palette'
import { CodeBlock } from './CodeBlock'
import { CpuPanel } from './CpuPanel'
import { PayloadView } from './PayloadView'
import { diffPayload } from './payload'
import { TraceGraph } from './TraceGraph'
import { Splitter } from './splitter'
import { useStoredSize } from './use-stored-size'
import { lintSql, worstSeverity, type SqlIssue } from './sql-lint'
import { clearDebug, isPaused, setPaused, useCacheEvents, useSpans } from './store'
import { connectDebugStream } from './subscribe'

/**
 * The dev-only data-flow debugger.
 *
 * Runs in its own window, opened by `open_debug_window`. It has no session, no
 * router and no query client: it only renders what the backend recorded.
 *
 * Layout. Row one is navigation beside evidence: groups, then the data path,
 * then the calls. Row two is the inspector, full width, because payloads and
 * statements are what you actually read and they were cramped in a third column.
 * Every divider drags.
 *
 * Colour carries meaning and nothing else. A group's hue marks every row and
 * rail that belongs to it, kind marks which side produced a span, and duration
 * heat marks what is slow.
 */

type Tab = 'calls' | 'cache' | 'cpu'
type InspectorTab = 'input' | 'output' | 'stack' | 'sql'

/** Where the last export went, so the header can name the file. */
type ExportedFile = { path: string; name: string }

/**
 * Hiding the fast work.
 *
 * The thresholds are derived from the heat scale's own boundaries, so the filter
 * and the colours can never disagree about what counts as slow. Nothing is
 * persisted on purpose: a filter that survives a reload is a filter that hides a
 * bug next session.
 */
const THRESHOLDS = [
  { value: 0, label: 'All' },
  { value: HEAT_BANDS.normal, label: `${HEAT_BANDS.normal}ms+` },
  { value: HEAT_BANDS.warm, label: `${HEAT_BANDS.warm}ms+` }
] as const

function useCopy(): (text: string) => void {
  return useCallback((text: string) => {
    void navigator.clipboard?.writeText(text).catch(() => undefined)
  }, [])
}

function StatusDot({ status }: { status: 'ok' | 'error' }): React.JSX.Element {
  return (
    <span
      aria-label={status}
      className={`inline-block size-1.5 shrink-0 ${status === 'error' ? 'bg-destructive' : 'bg-success'}`}
    />
  )
}

/** A kind chip. Neutral fill, coloured text and rail, so it reads at a glance. */
function KindBadge({
  color,
  children
}: {
  color: string
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <span
      className="inline-flex h-[1.125rem] shrink-0 items-center border-l-2 bg-muted px-1.5 font-mono text-[0.625rem] uppercase tracking-[0.08em]"
      style={{ color, borderColor: color }}
    >
      {children}
    </span>
  )
}

/**
 * A segmented button.
 *
 * The selected state has to be obvious at a glance, so it is a filled accent
 * rather than a slightly lighter grey. Two light tones next to each other is how
 * the previous version ended up with a tab you could not tell was active.
 */
function TabButton({
  active,
  disabled,
  onClick,
  children
}: {
  active: boolean
  disabled?: boolean
  onClick: () => void
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <button
      type="button"
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
      className={`whitespace-nowrap px-2.5 py-1 text-[0.6875rem] transition-colors ${
        active
          ? 'bg-primary font-medium text-primary-foreground'
          : disabled
            ? 'bg-muted/40 text-muted-foreground/40'
            : 'bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground'
      }`}
    >
      {children}
    </button>
  )
}

/** A duration, coloured by how much it costs. */
function Duration({ ms, className = '' }: { ms: number; className?: string }): React.JSX.Element {
  return (
    <span
      className={`font-mono tabular-nums ${className}`}
      style={{ color: heatColor(ms) }}
      title={`${ms.toFixed(2)} ms`}
    >
      {formatMs(ms)}
    </span>
  )
}

const AXIS_STEPS = [0, 0.25, 0.5, 0.75, 1] as const

/** The axis always speaks milliseconds below a second, so a tick reads as a cost. */
function axisLabel(ms: number): string {
  if (ms === 0) return '0 ms'
  if (ms < 1000) return `${ms < 10 ? ms.toFixed(2) : ms.toFixed(1)} ms`
  return formatMs(ms)
}

/**
 * The waterfall's scale, in milliseconds.
 *
 * A bar's width only means something against a ruler. Five ticks from zero to
 * the trace total let a reader tell 20ms from 200ms without hovering every bar.
 */
function TimeAxis({ total }: { total: number }): React.JSX.Element {
  return (
    <div
      aria-label="Time axis"
      className="relative mt-0.5 h-4 border-t border-border/60 select-none"
    >
      {AXIS_STEPS.map((step, index) => (
        <span
          key={step}
          className="absolute top-0.5 font-mono text-[0.5625rem] tabular-nums text-muted-foreground"
          style={{
            left: `${step * 100}%`,
            transform:
              index === 0
                ? undefined
                : index === AXIS_STEPS.length - 1
                  ? 'translateX(-100%)'
                  : 'translateX(-50%)'
          }}
        >
          {axisLabel(total * step)}
        </span>
      ))}
    </div>
  )
}

function PaneBar({
  title,
  meta,
  children
}: {
  title: string
  meta?: React.ReactNode
  children?: React.ReactNode
}): React.JSX.Element {
  return (
    <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border px-3">
      <span className="text-[0.625rem] font-medium uppercase tracking-[0.14em] text-muted-foreground">
        {title}
      </span>
      {meta && (
        <span className="truncate font-mono text-[0.625rem] text-muted-foreground">{meta}</span>
      )}
      <span className="flex-1" />
      {children}
    </div>
  )
}

function Legend(): React.JSX.Element {
  const items: { label: string; color: string }[] = [
    { label: 'UI', color: spanColor('renderer', 'rpc') },
    { label: 'Rust', color: spanColor('backend', 'rpc') },
    { label: 'SQL', color: spanColor('backend', 'sql') }
  ]
  return (
    <span className="hidden items-center gap-3 md:flex">
      {items.map((item) => (
        <span key={item.label} className="flex items-center gap-1">
          <span className="h-2 w-2" style={{ backgroundColor: item.color }} />
          <span className="font-mono text-[0.625rem] text-muted-foreground">{item.label}</span>
        </span>
      ))}
    </span>
  )
}

/* ------------------------------------------------------------------ sidebar */

function GroupList({
  groups,
  activeGroupId,
  activeTraceId,
  collapsed,
  onToggleGroup,
  onSelectTrace,
  hint
}: {
  groups: CallGroup[]
  activeGroupId: string | null
  activeTraceId: string | null
  collapsed: Set<string>
  onToggleGroup: (id: string) => void
  onSelectTrace: (traceId: string) => void
  hint?: string
}): React.JSX.Element {
  if (groups.length === 0) {
    return (
      <p className="px-3 py-6 text-[0.75rem] leading-relaxed text-muted-foreground">
        {hint ??
          'Nothing captured yet. Use the app and every call lands here, grouped by the screen it came from.'}
      </p>
    )
  }

  return (
    <div>
      {groups.map((group) => {
        const tone = groupColor(group.colorIndex)
        const isActive = group.id === activeGroupId
        const isCollapsed = collapsed.has(group.id)
        return (
          <section key={group.id}>
            <div
              className={`flex items-stretch border-b border-border/60 ${
                isActive ? 'bg-accent-soft' : ''
              }`}
            >
              <span className="w-[3px] shrink-0" style={{ backgroundColor: tone }} />
              <button
                type="button"
                aria-label={isCollapsed ? `Expand ${group.label}` : `Collapse ${group.label}`}
                aria-expanded={!isCollapsed}
                onClick={() => onToggleGroup(group.id)}
                className="flex w-6 shrink-0 items-start justify-center pt-2.5 text-muted-foreground transition-colors hover:text-foreground"
              >
                {isCollapsed ? (
                  <ChevronRight className="size-3" strokeWidth={2} />
                ) : (
                  <ChevronDown className="size-3" strokeWidth={2} />
                )}
              </button>
              <button
                type="button"
                onClick={() => {
                  const newest = group.traces[group.traces.length - 1]
                  if (newest) onSelectTrace(newest.traceId)
                }}
                className="flex min-w-0 flex-1 items-start py-2 pr-2 text-left transition-colors hover:bg-muted/40"
              >
                <span className="min-w-0 flex-1">
                  <span className="flex items-baseline gap-1.5">
                    <span className="truncate text-[0.8125rem] font-medium" style={{ color: tone }}>
                      {group.label}
                    </span>
                    <Duration ms={group.durationMs} className="ml-auto shrink-0 text-[0.625rem]" />
                  </span>
                  <span className="mt-0.5 flex items-center gap-1.5 font-mono text-[0.625rem] tabular-nums text-muted-foreground">
                    <span>{formatClock(group.startedAt)}</span>
                    <span>·</span>
                    <span>
                      {group.traces.length} call{group.traces.length === 1 ? '' : 's'}
                    </span>
                    {group.statements > 0 && (
                      <>
                        <span>·</span>
                        <span>{group.statements} sql</span>
                      </>
                    )}
                    {group.status === 'error' && <span className="text-destructive">· failed</span>}
                  </span>
                </span>
              </button>
            </div>

            {!isCollapsed &&
              [...group.traces].reverse().map((trace) => {
                const active = trace.traceId === activeTraceId
                return (
                  <button
                    key={trace.traceId}
                    type="button"
                    onClick={() => onSelectTrace(trace.traceId)}
                    aria-current={active ? 'true' : undefined}
                    style={{ borderLeftColor: tone }}
                    className={`flex w-full items-center gap-2 border-b border-l-2 border-border/40 py-1.5 pl-5 pr-2 text-left transition-colors ${
                      active ? 'bg-muted/70' : 'hover:bg-muted/40'
                    }`}
                  >
                    <StatusDot status={trace.status} />
                    <span
                      className={`min-w-0 flex-1 truncate font-mono text-[0.75rem] ${
                        active ? 'font-medium text-foreground' : 'text-foreground/85'
                      }`}
                    >
                      {trace.name}
                    </span>
                    <Duration ms={trace.durationMs} className="shrink-0 text-[0.625rem]" />
                  </button>
                )
              })}
          </section>
        )
      })}
    </div>
  )
}

/* --------------------------------------------------------------- call tree */

function SpanRows({
  rows,
  selectedId,
  onSelect,
  onToggle,
  collapsed,
  total,
  groupTone
}: {
  rows: SpanNode[]
  selectedId: string | null
  onSelect: (id: string) => void
  onToggle: (id: string) => void
  collapsed: Set<string>
  total: number
  groupTone: string
}): React.JSX.Element {
  return (
    <ul role="tree" aria-label="Spans">
      {rows.map((node) => {
        const active = node.id === selectedId
        const hasChildren = node.children.length > 0
        const isCollapsed = collapsed.has(node.id)
        const tone = spanColor(node.side, node.kind)
        const issues = node.kind === 'sql' ? lintSql(sqlOf(node)) : []
        const severity = worstSeverity(issues)
        return (
          <li
            key={node.id}
            role="treeitem"
            aria-selected={active}
            aria-expanded={hasChildren ? !isCollapsed : undefined}
            aria-level={node.depth + 1}
          >
            <div
              className={`flex cursor-default items-center gap-1.5 border-b border-border/40 py-1 pr-2 ${
                active ? 'bg-accent-soft' : 'hover:bg-muted/40'
              }`}
              style={{ paddingLeft: `${0.5 + node.depth * 1.1}rem` }}
              onClick={() => onSelect(node.id)}
            >
              <span
                className="h-4 w-[2px] shrink-0"
                style={{ backgroundColor: active ? groupTone : tone }}
              />
              <button
                type="button"
                aria-label={isCollapsed ? 'Expand' : 'Collapse'}
                className={`flex size-3.5 shrink-0 items-center justify-center ${
                  hasChildren ? 'text-muted-foreground hover:text-foreground' : 'invisible'
                }`}
                onClick={(event) => {
                  event.stopPropagation()
                  onToggle(node.id)
                }}
              >
                {isCollapsed ? (
                  <ChevronRight className="size-3" strokeWidth={2} />
                ) : (
                  <ChevronDown className="size-3" strokeWidth={2} />
                )}
              </button>

              <KindBadge color={tone}>
                {node.side === 'renderer' ? 'ui' : 'rust'} {node.kind}
              </KindBadge>

              <span
                className={`min-w-0 flex-1 truncate font-mono text-[0.75rem] ${
                  node.status === 'error' ? 'text-destructive' : 'text-foreground'
                }`}
                title={node.name}
              >
                {node.name}
              </span>

              {severity && (
                <span
                  aria-label={`${issues.length} SQL ${issues.length === 1 ? 'issue' : 'issues'}`}
                  className={`shrink-0 font-mono text-[0.625rem] ${
                    severity === 'error' ? 'text-destructive' : 'text-warning'
                  }`}
                >
                  {severity === 'error' ? '✗' : '!'}
                </span>
              )}

              <span className="hidden w-24 shrink-0 sm:block">
                <span className="block h-[3px] w-full bg-muted">
                  <span
                    className="block h-full"
                    style={{
                      width: `${Math.max(2, (node.durationMs / total) * 100)}%`,
                      backgroundColor: node.status === 'error' ? 'var(--destructive)' : tone
                    }}
                  />
                </span>
              </span>
              <Duration
                ms={node.durationMs}
                className="w-14 shrink-0 text-right text-[0.6875rem]"
              />
            </div>
          </li>
        )
      })}
    </ul>
  )
}

function sqlOf(node: SpanNode): string {
  return (node.input as { sql?: string } | undefined)?.sql ?? ''
}

/* --------------------------------------------------------------- inspector */

function IssueList({ issues }: { issues: SqlIssue[] }): React.JSX.Element {
  return (
    <ul className="border-t border-border/50 bg-warning-soft/50 px-3 py-1.5">
      {issues.map((issue) => (
        <li key={issue.rule} className="flex items-baseline gap-2 py-0.5">
          <span
            className={`shrink-0 font-mono text-[0.625rem] ${
              issue.severity === 'error' ? 'text-destructive' : 'text-warning'
            }`}
          >
            {issue.severity === 'error' ? '✗' : '!'}
          </span>
          <span className="min-w-0 flex-1 text-[0.6875rem] text-foreground/85">
            {issue.message}
          </span>
          <span className="shrink-0 font-mono text-[0.625rem] text-muted-foreground">
            {issue.rule}
          </span>
        </li>
      ))}
    </ul>
  )
}

function SpanInspector({
  node,
  ancestors,
  traceSpans,
  onSelect
}: {
  node: SpanNode | null
  ancestors: SpanNode[]
  traceSpans: SpanRecord[]
  onSelect: (id: string) => void
}): React.JSX.Element {
  const [tab, setTab] = useState<InspectorTab>('input')
  const copy = useCopy()
  const statements = useMemo(() => statementsOf(traceSpans), [traceSpans])
  const linted = useMemo(
    () => statements.map((entry) => ({ ...entry, issues: lintSql(entry.sql) })),
    [statements]
  )
  const issueCount = linted.reduce((count, entry) => count + entry.issues.length, 0)

  if (!node) {
    return (
      <p className="p-4 text-[0.75rem] leading-relaxed text-muted-foreground">
        Select a span to read its raw input and output, the call stack that led to it, and the
        statements it ran.
      </p>
    )
  }

  const tone = spanColor(node.side, node.kind)
  const tabs: { id: InspectorTab; label: React.ReactNode; disabled?: boolean }[] = [
    { id: 'input', label: 'Input' },
    { id: 'output', label: 'Output', disabled: node.output === undefined || node.output === null },
    {
      id: 'stack',
      label: `Stack${node.stack?.length ? ` ${node.stack.length}` : ''}`,
      disabled: !node.stack?.length
    },
    {
      id: 'sql',
      label: (
        <span className="flex items-center gap-1">
          SQL {statements.length}
          {issueCount > 0 && <span className="size-1.5 rounded-full bg-warning" />}
        </span>
      ),
      disabled: statements.length === 0
    }
  ]

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-3 py-1.5">
        {ancestors.length > 0 && (
          <span className="flex min-w-0 items-center gap-1 font-mono text-[0.625rem] text-muted-foreground">
            {ancestors.map((ancestor) => (
              <span key={ancestor.id} className="flex min-w-0 items-center gap-1">
                <button
                  type="button"
                  onClick={() => onSelect(ancestor.id)}
                  className="max-w-[9rem] truncate hover:text-foreground hover:underline"
                  title={ancestor.name}
                >
                  {ancestor.name}
                </button>
                <ChevronRight className="size-2.5 shrink-0" strokeWidth={2} />
              </span>
            ))}
          </span>
        )}
        <span className="flex min-w-0 items-center gap-1.5">
          <StatusDot status={node.status} />
          <span
            className={`min-w-0 truncate font-mono text-[0.8125rem] font-medium ${
              node.status === 'error' ? 'text-destructive' : ''
            }`}
          >
            {node.name}
          </span>
        </span>
        <KindBadge color={tone}>
          {node.side === 'renderer' ? 'ui' : 'rust'} {node.kind}
        </KindBadge>
        <span className="flex items-center gap-1.5 font-mono text-[0.625rem] text-muted-foreground">
          <Duration ms={node.durationMs} />
          <span>
            · {formatClock(node.startedAt)} · {node.id}
          </span>
        </span>
        <span className="flex-1" />
        <button
          type="button"
          aria-label="Copy span as JSON"
          className="text-muted-foreground transition-colors hover:text-foreground"
          onClick={() =>
            copy(JSON.stringify({ ...node, children: undefined, depth: undefined }, null, 2))
          }
        >
          <Copy className="size-3.5" strokeWidth={1.75} />
        </button>
      </div>

      {node.error && (
        <p className="shrink-0 bg-destructive-soft px-3 py-1 font-mono text-[0.625rem] text-destructive">
          {node.error.code ?? 'ERROR'} · {node.error.message}
        </p>
      )}

      <div className="flex shrink-0 items-center gap-px overflow-x-auto border-b border-border bg-border">
        {tabs.map((entry) => (
          <TabButton
            key={entry.id}
            active={tab === entry.id}
            disabled={entry.disabled}
            onClick={() => setTab(entry.id)}
          >
            {entry.label}
          </TabButton>
        ))}
      </div>

      <div className="flex min-h-0 flex-1 flex-col">
        {tab === 'input' && <PayloadView value={node.input ?? null} />}
        {tab === 'output' && <PayloadView value={node.output ?? null} />}
        {tab === 'stack' && (
          <div className="min-h-0 flex-1 overflow-auto">
            <ol className="p-2">
              {(node.stack ?? []).map((frame, index) => (
                <li
                  key={`${frame}-${index}`}
                  className="flex gap-2 border-b border-border/50 py-1 last:border-0"
                >
                  <span className="w-4 shrink-0 text-right font-mono text-[0.625rem] tabular-nums text-muted-foreground">
                    {index}
                  </span>
                  <span className="min-w-0 break-all font-mono text-[0.625rem] leading-[1.6] text-foreground">
                    {frame}
                  </span>
                </li>
              ))}
            </ol>
          </div>
        )}
        {tab === 'sql' && (
          <div className="min-h-0 flex-1 overflow-auto">
            <ol className="divide-y divide-border">
              {linted.map((entry) => (
                <li key={entry.span.id}>
                  <button
                    type="button"
                    onClick={() => onSelect(entry.span.id)}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-muted/40"
                  >
                    <Database
                      className="size-3 shrink-0"
                      style={{ color: spanColor('backend', 'sql') }}
                      strokeWidth={1.75}
                    />
                    <span className="min-w-0 flex-1 truncate font-mono text-[0.6875rem]">
                      {preview(entry.sql, 110)}
                    </span>
                    {entry.issues.length > 0 && (
                      <span
                        className={`shrink-0 font-mono text-[0.625rem] ${
                          worstSeverity(entry.issues) === 'error'
                            ? 'text-destructive'
                            : 'text-warning'
                        }`}
                      >
                        {entry.issues.length} {entry.issues.length === 1 ? 'issue' : 'issues'}
                      </span>
                    )}
                    <Duration ms={entry.span.durationMs} className="shrink-0 text-[0.625rem]" />
                  </button>
                  <div className="border-t border-border/50 bg-muted/25">
                    <CodeBlock text={entry.sql} language="sql" />
                  </div>
                  {entry.issues.length > 0 && <IssueList issues={entry.issues} />}
                </li>
              ))}
            </ol>
          </div>
        )}
      </div>
    </div>
  )
}

/* ------------------------------------------------------------- trace diff */

/**
 * The pinned capture beside the selected one, row for row.
 *
 * Rows come pre-paired by name and depth from `diffSpans`. Both durations keep
 * the heat the rest of the window uses, and the delta is stated in milliseconds
 * and percent. A span that only one side has is labelled instead of being shown
 * as a winner or a zero, because that is not what a comparison means.
 */
function DiffRows({
  rows,
  selectedKey,
  onSelect
}: {
  rows: SpanDiffRow[]
  selectedKey: string | null
  onSelect: (key: string) => void
}): React.JSX.Element {
  if (rows.length === 0) {
    return (
      <p className="px-3 py-6 text-[0.75rem] text-muted-foreground">
        Neither capture has a span to line up.
      </p>
    )
  }

  return (
    <div>
      <div className="sticky top-0 z-10 flex items-center gap-1.5 border-b border-border bg-muted py-1 pl-2 pr-2 font-mono text-[0.5625rem] uppercase tracking-[0.1em] text-muted-foreground">
        <span className="flex-1">Span</span>
        <span className="w-16 shrink-0 text-right">Pinned</span>
        <span className="w-16 shrink-0 text-right">Selected</span>
        <span className="w-28 shrink-0 text-right">Delta</span>
      </div>
      <ul role="tree" aria-label="Span diff">
        {rows.map((row) => {
          const active = row.key === selectedKey
          const tone = spanColor(row.side, row.kind)
          return (
            <li key={row.key} role="treeitem" aria-selected={active} aria-level={row.depth + 1}>
              <div
                className={`flex cursor-default items-center gap-1.5 border-b border-border/40 py-1 pr-2 ${
                  active ? 'bg-accent-soft' : 'hover:bg-muted/40'
                }`}
                style={{ paddingLeft: `${0.5 + row.depth * 1.1}rem` }}
                onClick={() => onSelect(row.key)}
              >
                <span className="h-4 w-[2px] shrink-0" style={{ backgroundColor: tone }} />
                <KindBadge color={tone}>
                  {row.side === 'renderer' ? 'ui' : 'rust'} {row.kind}
                </KindBadge>
                <span
                  className="min-w-0 flex-1 truncate font-mono text-[0.75rem] text-foreground"
                  title={row.name}
                >
                  {row.name}
                </span>
                <span className="w-16 shrink-0 text-right">
                  {row.pinned ? (
                    <Duration ms={row.pinned.durationMs} className="text-[0.6875rem]" />
                  ) : (
                    <span className="font-mono text-[0.6875rem] text-muted-foreground">—</span>
                  )}
                </span>
                <span className="w-16 shrink-0 text-right">
                  {row.current ? (
                    <Duration ms={row.current.durationMs} className="text-[0.6875rem]" />
                  ) : (
                    <span className="font-mono text-[0.6875rem] text-muted-foreground">—</span>
                  )}
                </span>
                <span className="w-28 shrink-0 text-right font-mono text-[0.6875rem] tabular-nums">
                  {row.presence === 'both' ? (
                    <>
                      <span>{formatMsDelta(row.deltaMs ?? 0)}</span>
                      <span className="ml-1 text-muted-foreground">
                        {formatPercentDelta(row.deltaPercent)}
                      </span>
                    </>
                  ) : (
                    <span className="uppercase tracking-[0.08em] text-muted-foreground">
                      {row.presence}
                    </span>
                  )}
                </span>
              </div>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

const MAX_CHANGED_VALUES = 100

/** `output` + `[0].name` reads better as `output[0].name` than `output.[0].name`. */
function underRoot(root: string, path: string): string {
  return path.startsWith('[') ? `${root}${path}` : `${root}.${path}`
}

interface DiffChange {
  path: string
  pinned: string
  current: string
}

function payloadChanges(row: SpanDiffRow): DiffChange[] {
  if (!row.pinned || !row.current) return []
  const input = diffPayload(row.pinned.input, row.current.input)
  const output = diffPayload(row.pinned.output, row.current.output)
  return [
    ...input.changes.map((change) => ({ ...change, path: underRoot('input', change.path) })),
    ...output.changes.map((change) => ({ ...change, path: underRoot('output', change.path) }))
  ]
}

/** Timing and payload changes for the diff row in focus. */
function DiffInspector({ row }: { row: SpanDiffRow | null }): React.JSX.Element {
  const changed = row ? payloadChanges(row) : []

  if (!row) {
    return (
      <p className="p-4 text-[0.75rem] leading-relaxed text-muted-foreground">
        Pick a row to compare its timing and the values that crossed the boundary.
      </p>
    )
  }

  const tone = spanColor(row.side, row.kind)
  const shown = changed.slice(0, MAX_CHANGED_VALUES)
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-3 py-1.5">
        <StatusDot status={(row.current ?? row.pinned)?.status ?? 'ok'} />
        <span className="min-w-0 truncate font-mono text-[0.8125rem] font-medium">{row.name}</span>
        <KindBadge color={tone}>
          {row.side === 'renderer' ? 'ui' : 'rust'} {row.kind}
        </KindBadge>
        <span className="flex items-center gap-1.5 font-mono text-[0.625rem] text-muted-foreground">
          <span>pinned</span>
          {row.pinned ? <Duration ms={row.pinned.durationMs} /> : <span>—</span>}
          <span>→</span>
          <span>selected</span>
          {row.current ? <Duration ms={row.current.durationMs} /> : <span>—</span>}
        </span>
        {row.presence === 'both' ? (
          <span className="font-mono text-[0.6875rem] tabular-nums">
            {formatMsDelta(row.deltaMs ?? 0)}
            <span className="ml-1 text-muted-foreground">
              {formatPercentDelta(row.deltaPercent)}
            </span>
          </span>
        ) : (
          <KindBadge color="var(--muted-foreground)">{row.presence}</KindBadge>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        {row.presence !== 'both' ? (
          <p className="p-4 text-[0.75rem] text-muted-foreground">
            This span exists in only one capture, so it has no timing or payload to compare.
          </p>
        ) : shown.length === 0 ? (
          <p className="p-4 text-[0.75rem] text-muted-foreground">No payload values changed.</p>
        ) : (
          <table className="w-full border-collapse font-mono text-[0.6875rem]">
            <thead>
              <tr className="text-left text-[0.5625rem] uppercase tracking-[0.1em] text-muted-foreground">
                <th className="border-b border-border px-3 py-1 font-medium">Path</th>
                <th className="border-b border-border px-3 py-1 font-medium">Pinned</th>
                <th className="border-b border-border px-3 py-1 font-medium">Selected</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((change) => (
                <tr key={change.path} className="border-b border-border/40">
                  <td className="px-3 py-1 text-foreground/85">{change.path}</td>
                  <td className="px-3 py-1 text-muted-foreground">{change.pinned}</td>
                  <td className="px-3 py-1 text-foreground">{change.current}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {changed.length > shown.length && (
          <p className="px-3 py-1 font-mono text-[0.625rem] text-muted-foreground">
            {changed.length - shown.length} more changed values are not shown.
          </p>
        )}
      </div>
    </div>
  )
}

/* ------------------------------------------------------------- cache panes */

function CacheList({
  events,
  selectedId,
  onSelect,
  hint
}: {
  events: CacheEvent[]
  selectedId: string | null
  onSelect: (id: string) => void
  hint?: string
}): React.JSX.Element {
  if (events.length === 0) {
    return (
      <p className="px-3 py-6 text-[0.75rem] leading-relaxed text-muted-foreground">
        {hint ??
          'No cache activity yet. Every query fetch, mutation and invalidation shows up here as TanStack reports it.'}
      </p>
    )
  }
  return (
    <ul>
      {[...events].reverse().map((event) => (
        <li key={event.id}>
          <button
            type="button"
            onClick={() => onSelect(event.id)}
            className={`flex w-full items-center gap-2 border-b border-border/40 px-3 py-1.5 text-left transition-colors ${
              event.id === selectedId ? 'bg-accent-soft' : 'hover:bg-muted/40'
            }`}
          >
            <KindBadge color={event.kind === 'mutation' ? 'var(--stamp)' : 'var(--chart-2)'}>
              {event.kind}
            </KindBadge>
            <span className="min-w-0 flex-1 truncate font-mono text-[0.75rem]">{event.key}</span>
            <span className="shrink-0 font-mono text-[0.625rem] text-muted-foreground">
              {event.action}
            </span>
            <span
              className={`w-14 shrink-0 text-right font-mono text-[0.625rem] ${
                event.status === 'error' ? 'text-destructive' : 'text-muted-foreground'
              }`}
            >
              {event.status}
            </span>
            <span className="w-16 shrink-0 text-right">
              {event.durationMs !== undefined && (
                <Duration ms={event.durationMs} className="text-[0.625rem]" />
              )}
            </span>
            <span className="w-20 shrink-0 text-right font-mono text-[0.625rem] tabular-nums text-muted-foreground">
              {formatClock(event.at)}
            </span>
          </button>
        </li>
      ))}
    </ul>
  )
}

function CacheInspector({ event }: { event: CacheEvent | null }): React.JSX.Element {
  const copy = useCopy()
  if (!event) {
    return (
      <p className="p-4 text-[0.75rem] leading-relaxed text-muted-foreground">
        Select an event to read the cached data and the variables that produced it.
      </p>
    )
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1.5">
        <KindBadge color={event.kind === 'mutation' ? 'var(--stamp)' : 'var(--chart-2)'}>
          {event.kind}
        </KindBadge>
        <span className="min-w-0 flex-1 truncate font-mono text-[0.8125rem]">{event.key}</span>
        <span className="flex items-center gap-1.5 font-mono text-[0.625rem] text-muted-foreground">
          <span>
            {event.action} · {event.status}
          </span>
          {event.durationMs !== undefined && <Duration ms={event.durationMs} />}
        </span>
        <button
          type="button"
          aria-label="Copy event as JSON"
          className="text-muted-foreground transition-colors hover:text-foreground"
          onClick={() => copy(JSON.stringify(event, null, 2))}
        >
          <Copy className="size-3.5" strokeWidth={1.75} />
        </button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col">
        {event.error && (
          <p className="m-3 shrink-0 bg-destructive-soft px-2 py-1 font-mono text-[0.625rem] text-destructive">
            {event.error}
          </p>
        )}
        <PayloadView value={event.data ?? event.variables ?? null} />
      </div>
    </div>
  )
}

/* -------------------------------------------------------------------- page */

export default function DebugPage(): React.JSX.Element {
  const spans = useSpans()
  const cacheEvents = useCacheEvents()
  const [tab, setTab] = useState<Tab>('calls')
  const [filter, setFilter] = useState('')
  const [cacheFilter, setCacheFilter] = useState('')
  const [threshold, setThreshold] = useState(0)
  const [paused, setPausedState] = useState(isPaused())
  const [selectedTraceId, setSelectedTraceId] = useState<string | null>(null)
  const [selectedSpanId, setSelectedSpanId] = useState<string | null>(null)
  const [selectedCacheId, setSelectedCacheId] = useState<string | null>(null)
  const [pinnedTraceId, setPinnedTraceId] = useState<string | null>(null)
  const [selectedDiffKey, setSelectedDiffKey] = useState<string | null>(null)
  const [exportedFile, setExportedFile] = useState<ExportedFile | null>(null)
  const [exportError, setExportError] = useState<string | null>(null)
  const [collapsedSpans, setCollapsedSpans] = useState<Set<string>>(new Set())
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set())
  const treeRef = useRef<HTMLDivElement>(null)

  const [sidebarWidth, setSidebarWidth] = useStoredSize('debug.sidebar', 288, 200, 480)
  const [graphWidth, setGraphWidth] = useStoredSize('debug.graph', 430, 220, 780)
  const [inspectorHeight, setInspectorHeight] = useStoredSize('debug.inspector', 300, 140, 640)

  // Subscribe first, then backfill, so nothing that happens while the window is
  // opening is lost. This is the only way in: the app window shares no memory
  // with this one.
  useEffect(() => {
    let stop: (() => void) | undefined
    let cancelled = false
    void connectDebugStream()
      .then((disconnect) => {
        if (cancelled) disconnect()
        else stop = disconnect
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
      stop?.()
    }
  }, [])

  const traces = useMemo(() => summarizeTraces(spans), [spans])
  const visibleTraces = useMemo(
    () => (threshold === 0 ? traces : traces.filter((trace) => trace.durationMs >= threshold)),
    [traces, threshold]
  )
  const groups = useMemo(() => groupTraces(visibleTraces), [visibleTraces])

  const needle = filter.trim().toLowerCase()
  const visibleGroups = useMemo(() => {
    const matched = needle
      ? groups.filter(
          (group) =>
            group.label.toLowerCase().includes(needle) ||
            group.route.toLowerCase().includes(needle) ||
            group.traces.some(
              (trace) =>
                trace.name.toLowerCase().includes(needle) ||
                (trace.error?.message ?? '').toLowerCase().includes(needle)
            )
        )
      : groups
    return [...matched].reverse()
  }, [groups, needle])

  const emptyHint = needle
    ? `No call matches "${filter.trim()}"${threshold > 0 ? ` at ${threshold}ms or longer` : ''}.`
    : threshold > 0
      ? `Nothing took ${threshold}ms or longer. Lower the filter, or use the app and a slow call will appear.`
      : undefined

  // Derived, never stored: the newest trace until the person picks one. A
  // debugger that jumps while you are reading is worse than no debugger.
  const activeTraceId = useMemo(() => {
    if (selectedTraceId && visibleTraces.some((trace) => trace.traceId === selectedTraceId)) {
      return selectedTraceId
    }
    return visibleTraces[0]?.traceId ?? null
  }, [visibleTraces, selectedTraceId])

  const activeGroup = useMemo(
    () =>
      groups.find((group) => group.traces.some((trace) => trace.traceId === activeTraceId)) ?? null,
    [groups, activeTraceId]
  )

  const allTraceSpans = useMemo(
    () => (activeTraceId ? spans.filter((span) => span.traceId === activeTraceId) : []),
    [spans, activeTraceId]
  )
  // The threshold hides fast work from the tree, the graph and the waterfall.
  // The inspector still lists every statement of the trace, because "what did
  // this call run" and "what was slow" are different questions.
  const traceSpans = useMemo(
    () =>
      threshold === 0
        ? allTraceSpans
        : allTraceSpans.filter((span) => span.durationMs >= threshold),
    [allTraceSpans, threshold]
  )
  const tree = useMemo(() => buildTree(traceSpans), [traceSpans])
  const allRows = useMemo(() => flattenTree(tree), [tree])
  const rows = useMemo(() => {
    const out: SpanNode[] = []
    const walk = (node: SpanNode): void => {
      out.push(node)
      if (!collapsedSpans.has(node.id)) node.children.forEach(walk)
    }
    tree.forEach(walk)
    return out
  }, [tree, collapsedSpans])
  const total = useMemo(
    () => Math.max(0.5, ...allTraceSpans.map((span) => span.durationMs)),
    [allTraceSpans]
  )
  const bars = useMemo(() => waterfall(traceSpans), [traceSpans])

  const activeSpanId = useMemo(() => {
    if (selectedSpanId && allRows.some((row) => row.id === selectedSpanId)) return selectedSpanId
    return rows[0]?.id ?? null
  }, [allRows, rows, selectedSpanId])

  const selectedNode = useMemo(
    () => allRows.find((row) => row.id === activeSpanId) ?? null,
    [allRows, activeSpanId]
  )
  const ancestors = useMemo(() => {
    const byId = new Map(allRows.map((row) => [row.id, row]))
    const chain: SpanNode[] = []
    let cursor = selectedNode?.parentId ? byId.get(selectedNode.parentId) : undefined
    while (cursor && chain.length < 12) {
      chain.unshift(cursor)
      cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined
    }
    return chain
  }, [allRows, selectedNode])
  const selectedCache = useMemo(
    () => cacheEvents.find((event) => event.id === selectedCacheId) ?? null,
    [cacheEvents, selectedCacheId]
  )

  // The pinned call is a comparison, not a selection: it stays put while the
  // person clicks through other traces. A trace that has aged out of the buffer
  // simply stops comparing; the chip names what was pinned so it is never a
  // mystery, and unpinning clears every piece of diff state.
  const pinnedSpans = useMemo(
    () => (pinnedTraceId ? spans.filter((span) => span.traceId === pinnedTraceId) : []),
    [spans, pinnedTraceId]
  )
  const pinnedSummary = useMemo(
    () => traces.find((trace) => trace.traceId === pinnedTraceId) ?? null,
    [traces, pinnedTraceId]
  )
  const comparing =
    pinnedTraceId !== null && pinnedTraceId !== activeTraceId && pinnedSpans.length > 0
  const diffRows = useMemo(
    () => (comparing ? diffSpans(pinnedSpans, allTraceSpans) : []),
    [comparing, pinnedSpans, allTraceSpans]
  )
  const activeDiff = useMemo(
    () => diffRows.find((row) => row.key === selectedDiffKey) ?? diffRows[0] ?? null,
    [diffRows, selectedDiffKey]
  )

  const cacheNeedle = cacheFilter.trim().toLowerCase()
  const visibleCache = useMemo(
    () =>
      cacheNeedle
        ? cacheEvents.filter(
            (event) =>
              event.key.toLowerCase().includes(cacheNeedle) ||
              event.action.toLowerCase().includes(cacheNeedle)
          )
        : cacheEvents,
    [cacheEvents, cacheNeedle]
  )
  const cacheHint = cacheNeedle
    ? `No cache event matches "${cacheFilter.trim()}".`
    : undefined

  const groupTone = activeGroup ? groupColor(activeGroup.colorIndex) : 'var(--primary)'

  const toggleGroup = useCallback((id: string) => {
    setCollapsedGroups((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const unpin = useCallback(() => {
    setPinnedTraceId(null)
    setSelectedDiffKey(null)
  }, [])

  const toggleSpan = useCallback((id: string) => {
    setCollapsedSpans((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const move = useCallback(
    (delta: number) => {
      if (rows.length === 0) return
      const index = rows.findIndex((row) => row.id === activeSpanId)
      const next = Math.min(rows.length - 1, Math.max(0, (index === -1 ? 0 : index) + delta))
      setSelectedSpanId(rows[next].id)
    },
    [rows, activeSpanId]
  )

  const onTreeKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        move(1)
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        move(-1)
      } else if (event.key === 'ArrowRight' && activeSpanId) {
        event.preventDefault()
        setCollapsedSpans((current) => {
          const next = new Set(current)
          next.delete(activeSpanId)
          return next
        })
      } else if (event.key === 'ArrowLeft' && activeSpanId) {
        event.preventDefault()
        toggleSpan(activeSpanId)
      }
    },
    [move, activeSpanId, toggleSpan]
  )

  const errors = traces.filter((trace) => trace.status === 'error').length
  const statements = spans.filter((span) => span.kind === 'sql').length
  const activeTrace: TraceSummary | null =
    traces.find((trace) => trace.traceId === activeTraceId) ?? null

  // Export is a deliberate share of what is on screen: the command writes the
  // ring's copy of this call through the native save dialog, so a colleague can
  // load the exact capture. A cancelled dialog changed nothing, so it says
  // nothing.
  const exportTrace = useCallback(async () => {
    if (!activeTraceId) return
    setExportedFile(null)
    setExportError(null)
    try {
      const path = await invoke<string | null>('debug_export_trace', { traceId: activeTraceId })
      if (path) setExportedFile({ path, name: path.split(/[\\/]/).pop() ?? path })
    } catch (error) {
      setExportError(error instanceof Error ? error.message : String(error))
    }
  }, [activeTraceId])

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-background text-foreground">
      <header className="flex h-11 shrink-0 items-center gap-3 border-b border-border bg-card px-4">
        <button
          type="button"
          onClick={() => {
            if (!('__TAURI_INTERNALS__' in window)) return
            void getCurrentWindow()
              .close()
              .catch(() => undefined)
          }}
          className="flex items-center gap-1.5 text-[0.75rem] text-muted-foreground transition-colors hover:text-foreground"
        >
          <X className="size-3.5" strokeWidth={1.75} />
          Close
        </button>

        <span className="h-4 w-px bg-border" />

        <h1 className="text-[0.875rem] font-semibold tracking-tight">Data flow</h1>
        {tab !== 'cpu' && (
          <span className="hidden items-center gap-1.5 text-[0.6875rem] text-muted-foreground sm:flex">
            <span className={`size-1.5 ${paused ? 'bg-warning' : 'bg-success'}`} />
            {paused ? 'paused' : 'recording'}
          </span>
        )}

        <div className="ml-2 flex items-center gap-px bg-border">
          <TabButton active={tab === 'calls'} onClick={() => setTab('calls')}>
            Calls
          </TabButton>
          <TabButton active={tab === 'cache'} onClick={() => setTab('cache')}>
            Cache
          </TabButton>
          <TabButton active={tab === 'cpu'} onClick={() => setTab('cpu')}>
            CPU
          </TabButton>
        </div>

        {tab === 'calls' && (
          <>
            <input
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              placeholder="Filter by screen or channel"
              aria-label="Filter traces"
              className="ml-auto h-7 w-56 border border-border bg-background px-2 font-mono text-[0.6875rem] outline-none placeholder:text-muted-foreground/70 focus:border-rule-strong"
            />

            <div
              className="flex items-center gap-px bg-border"
              role="group"
              aria-label="Minimum call duration"
            >
              {THRESHOLDS.map((option) => (
                <TabButton
                  key={option.value}
                  active={threshold === option.value}
                  onClick={() => setThreshold(option.value)}
                >
                  {option.label}
                </TabButton>
              ))}
            </div>
          </>
        )}

        {tab !== 'cpu' && (
          <>
            <div
              className={`${tab === 'cache' ? 'ml-auto ' : ''}flex items-center gap-2 font-mono text-[0.625rem] tabular-nums text-muted-foreground`}
            >
              <span>
                {groups.length} group{groups.length === 1 ? '' : 's'}
              </span>
              <span>·</span>
              <span>
                {visibleTraces.length}
                {threshold === 0 ? '' : `/${traces.length}`} calls
              </span>
              <span>·</span>
              <span>{statements} sql</span>
              {errors > 0 && (
                <>
                  <span>·</span>
                  <span className="text-destructive">{errors} failed</span>
                </>
              )}
            </div>

            <button
              type="button"
              disabled={!activeTraceId}
              onClick={() => void exportTrace()}
              aria-label="Export this call as a trace file"
              className="flex h-7 items-center gap-1.5 border border-border px-2 text-[0.6875rem] text-muted-foreground transition-colors enabled:hover:border-rule-strong enabled:hover:text-foreground disabled:opacity-40"
            >
              <Download className="size-3.5" strokeWidth={1.75} />
              Export
            </button>
            {exportedFile && (
              <span
                title={exportedFile.path}
                className="max-w-[16rem] truncate text-[0.625rem] text-success"
              >
                Saved {exportedFile.name}
              </span>
            )}
            {exportError && (
              <span
                role="alert"
                className="max-w-[16rem] truncate text-[0.625rem] text-destructive"
              >
                {exportError}
              </span>
            )}
            <button
              type="button"
              aria-label={paused ? 'Resume capture' : 'Pause capture'}
              onClick={() => {
                const next = !paused
                setPaused(next)
                setPausedState(next)
              }}
              className="flex size-7 items-center justify-center border border-border text-muted-foreground transition-colors hover:border-rule-strong hover:text-foreground"
            >
              {paused ? (
                <Play className="size-3.5" strokeWidth={1.75} />
              ) : (
                <Pause className="size-3.5" strokeWidth={1.75} />
              )}
            </button>
            <button
              type="button"
              aria-label="Clear captured spans"
              onClick={() => {
                clearDebug()
                setSelectedTraceId(null)
                setSelectedSpanId(null)
                setSelectedCacheId(null)
                setPinnedTraceId(null)
                setSelectedDiffKey(null)
              }}
              className="flex size-7 items-center justify-center border border-border text-muted-foreground transition-colors hover:border-destructive hover:text-destructive"
            >
              <Trash2 className="size-3.5" strokeWidth={1.75} />
            </button>
          </>
        )}
      </header>

      {tab === 'calls' ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex min-h-0 flex-1">
            <aside
              aria-label="Groups"
              className="flex shrink-0 flex-col border-r border-border"
              style={{ width: sidebarWidth }}
            >
              <PaneBar title="Groups" meta={`${visibleGroups.length}`} />
              <div className="min-h-0 flex-1 overflow-auto">
                <GroupList
                  groups={visibleGroups}
                  activeGroupId={activeGroup?.id ?? null}
                  activeTraceId={activeTraceId}
                  collapsed={collapsedGroups}
                  onToggleGroup={toggleGroup}
                  onSelectTrace={setSelectedTraceId}
                  hint={emptyHint}
                />
              </div>
            </aside>

            <Splitter
              orientation="vertical"
              size={sidebarWidth}
              min={200}
              max={480}
              onResize={setSidebarWidth}
              label="Resize group sidebar"
            />

            <div
              className="flex shrink-0 flex-col border-r border-border"
              style={{ width: graphWidth }}
            >
              <PaneBar title="Data path" meta={activeTrace?.name}>
                <Legend />
              </PaneBar>
              <div className="min-h-0 flex-1">
                <TraceGraph
                  spans={traceSpans}
                  selectedId={activeSpanId}
                  onSelect={setSelectedSpanId}
                />
              </div>
            </div>

            <Splitter
              orientation="vertical"
              size={graphWidth}
              min={220}
              max={780}
              onResize={setGraphWidth}
              label="Resize data path"
            />

            <section className="flex min-w-0 flex-1 flex-col">
              <PaneBar
                title="Calls"
                meta={
                  comparing
                    ? `${diffRows.length} rows · pinned vs selected`
                    : activeTrace
                      ? `${traceSpans.length} spans · ${formatMs(bars.total)}`
                      : 'no call selected'
                }
              >
                {pinnedTraceId ? (
                  <span
                    aria-label={`Pinned ${pinnedSummary?.name ?? 'trace'}`}
                    className="flex min-w-0 items-center gap-1 font-mono text-[0.625rem] text-muted-foreground"
                  >
                    <Pin className="size-3 shrink-0" strokeWidth={1.75} />
                    <span className="max-w-[12rem] truncate">
                      {pinnedSummary
                        ? `${formatClock(pinnedSummary.startedAt)} · ${pinnedSummary.name}`
                        : 'pinned call left the buffer'}
                    </span>
                    <button
                      type="button"
                      aria-label="Unpin trace"
                      onClick={unpin}
                      className="ml-0.5 shrink-0 text-muted-foreground transition-colors hover:text-foreground"
                    >
                      <X className="size-3" strokeWidth={2} />
                    </button>
                  </span>
                ) : (
                  <button
                    type="button"
                    aria-label="Pin this call"
                    disabled={!activeTraceId}
                    onClick={() => {
                      if (!activeTraceId) return
                      setPinnedTraceId(activeTraceId)
                      setSelectedDiffKey(null)
                    }}
                    className="flex items-center gap-1 text-[0.625rem] text-muted-foreground transition-colors enabled:hover:text-foreground disabled:opacity-40"
                  >
                    <Pin className="size-3" strokeWidth={1.75} />
                    Pin
                  </button>
                )}
                {!comparing && pinnedTraceId !== null && pinnedTraceId === activeTraceId && (
                  <span className="whitespace-nowrap text-[0.625rem] text-muted-foreground">
                    select another call to compare
                  </span>
                )}
                {!comparing && (
                  <span className="flex items-center gap-1 text-[0.625rem] text-muted-foreground">
                    ↑↓ move · ←→ collapse
                  </span>
                )}
              </PaneBar>

              {traceSpans.length > 0 && (
                <div className="shrink-0 border-b border-border px-3 py-1.5">
                  <div className="relative h-4 w-full bg-muted/50">
                    {bars.bars.map((bar) => (
                      <button
                        key={bar.span.id}
                        type="button"
                        aria-label={bar.span.name}
                        title={`${bar.span.name} · ${formatMs(bar.span.durationMs)}`}
                        onClick={() => setSelectedSpanId(bar.span.id)}
                        className="absolute top-0 h-full opacity-75 transition-opacity hover:opacity-100"
                        style={{
                          left: `${bar.left * 100}%`,
                          width: `${bar.width * 100}%`,
                          backgroundColor:
                            bar.span.status === 'error'
                              ? 'var(--destructive)'
                              : spanColor(bar.span.side, bar.span.kind)
                        }}
                      />
                    ))}
                  </div>
                  <TimeAxis total={bars.total} />
                </div>
              )}

              {comparing ? (
                <div className="min-h-0 flex-1 overflow-auto">
                  <DiffRows
                    rows={diffRows}
                    selectedKey={activeDiff?.key ?? null}
                    onSelect={setSelectedDiffKey}
                  />
                </div>
              ) : (
                <div
                  ref={treeRef}
                  tabIndex={0}
                  role="presentation"
                  onKeyDown={onTreeKeyDown}
                  className="min-h-0 flex-1 overflow-auto outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  {rows.length > 0 ? (
                    <SpanRows
                      rows={rows}
                      selectedId={activeSpanId}
                      onSelect={setSelectedSpanId}
                      collapsed={collapsedSpans}
                      onToggle={toggleSpan}
                      total={total}
                      groupTone={groupTone}
                    />
                  ) : (
                    <p className="px-3 py-6 text-[0.75rem] text-muted-foreground">
                      Select a call in the sidebar to see its spans.
                    </p>
                  )}
                </div>
              )}
            </section>
          </div>

          <Splitter
            orientation="horizontal"
            invert
            size={inspectorHeight}
            min={140}
            max={640}
            onResize={setInspectorHeight}
            label="Resize inspector"
          />

          <div
            className="flex shrink-0 flex-col border-t border-border"
            style={{ height: inspectorHeight }}
          >
            {comparing ? (
              <DiffInspector row={activeDiff} />
            ) : (
              <SpanInspector
                key={selectedNode?.id ?? 'empty'}
                node={selectedNode}
                ancestors={ancestors}
                traceSpans={allTraceSpans}
                onSelect={setSelectedSpanId}
              />
            )}
          </div>
        </div>
      ) : tab === 'cache' ? (
        <div className="flex min-h-0 flex-1">
          <div className="flex min-w-0 flex-1 flex-col border-r border-border">
            <PaneBar
              title="Query and mutation cache"
              meta={
                visibleCache.length === cacheEvents.length
                  ? `${cacheEvents.length}`
                  : `${visibleCache.length}/${cacheEvents.length}`
              }
            >
              <input
                value={cacheFilter}
                onChange={(event) => setCacheFilter(event.target.value)}
                placeholder="Filter by key or action"
                aria-label="Filter cache events"
                className="h-6 w-52 border border-border bg-background px-2 font-mono text-[0.6875rem] outline-none placeholder:text-muted-foreground/70 focus:border-rule-strong"
              />
            </PaneBar>
            <div className="min-h-0 flex-1 overflow-auto">
              <CacheList
                events={visibleCache}
                selectedId={selectedCacheId}
                onSelect={setSelectedCacheId}
                hint={cacheHint}
              />
            </div>
          </div>
          <div className="flex w-[32rem] shrink-0 flex-col">
            <PaneBar title="Event" />
            <CacheInspector event={selectedCache} />
          </div>
        </div>
      ) : (
        <CpuPanel />
      )}
    </div>
  )
}
