/**
 * The debugger's domain model.
 *
 * One record shape is shared by both sides and by the JSONL file the CLI reads:
 * a span. A trace is the set of spans that share a `traceId`, and the tree is
 * built from `parentId`.
 *
 * Above that sits the group. A screen is never one call: navigating to Dashboard
 * fires the summary, the company profile, the licence check and three list
 * queries inside 200ms. Grouping turns that burst into one unit you can name,
 * colour and jump to, instead of six rows you have to read to recognise.
 *
 * Every view — sidebar, waterfall, tree, inspector, graph — is a projection of
 * these three structures. Adding a capture point means emitting spans.
 */

export type SpanSide = 'renderer' | 'backend'

/**
 * What produced a span.
 *
 * `query` is the renderer span a TanStack query or mutation opens around the
 * work that caused the call, so a trace reads query → RPC → command → SQL.
 * It is renderer work like `rpc`, so it shares the UI colour rather than
 * introducing a fourth role.
 */
export type SpanKind = 'rpc' | 'sql' | 'query'
export type SpanStatus = 'ok' | 'error'

export interface SpanError {
  code?: string
  message: string
}

export interface SpanRecord {
  id: string
  traceId: string
  parentId: string | null
  side: SpanSide
  kind: SpanKind
  name: string
  /** Epoch milliseconds, so spans from both sides sort on one axis. */
  startedAt: number
  durationMs: number
  status: SpanStatus
  input?: unknown
  output?: unknown
  error?: SpanError | null
  /** Renderer JS frames, outermost last. Backend spans leave this empty. */
  stack?: string[]
  /** The hash route the call was made from. Renderer spans only. */
  route?: string
}

export interface SpanNode extends SpanRecord {
  depth: number
  children: SpanNode[]
  /** A "+3 more" placeholder the graph adds when a parent has too many children. */
  synthetic?: boolean
}

export interface TraceSummary {
  traceId: string
  name: string
  route: string
  startedAt: number
  durationMs: number
  status: SpanStatus
  spans: number
  statements: number
  error?: SpanError | null
}

/**
 * A burst of related calls: same screen, no long gap between them.
 *
 * `colorIndex` is its position in the unfiltered group list, so filtering the
 * sidebar never reshuffles the colours.
 */
export interface CallGroup {
  id: string
  route: string
  label: string
  startedAt: number
  durationMs: number
  status: SpanStatus
  statements: number
  colorIndex: number
  traces: TraceSummary[]
}

/** A renderer data-layer event, from TanStack Query's caches. */
export interface CacheEvent {
  id: string
  at: number
  kind: 'query' | 'mutation'
  action: string
  key: string
  status: string
  data?: unknown
  error?: string
  variables?: unknown
  /** Time from fetch or mutation start to settle, when the event carried one. */
  durationMs?: number
}

/** A gap longer than this starts a new group even on the same screen. */
export const GROUP_GAP_MS = 1200

function byStart(a: SpanRecord, b: SpanRecord): number {
  return a.startedAt - b.startedAt || a.id.localeCompare(b.id)
}

/**
 * Groups spans into traces. A trace is named after the renderer call, because
 * that is the thing a person recognises.
 */
export function summarizeTraces(spans: SpanRecord[]): TraceSummary[] {
  const groups = new Map<string, SpanRecord[]>()
  for (const span of spans) {
    const list = groups.get(span.traceId)
    if (list) list.push(span)
    else groups.set(span.traceId, [span])
  }

  const traces: TraceSummary[] = []
  for (const [traceId, list] of groups) {
    const ordered = [...list].sort(byStart)
    // Name the trace after the RPC channel, not the query span that opened the
    // trace: `accounts:groups` is what a person recognises, a key is not.
    const root =
      ordered.find((span) => span.side === 'renderer' && span.kind === 'rpc') ??
      ordered.find((span) => span.side === 'renderer') ??
      ordered[0]
    const startedAt = ordered[0].startedAt
    const ends = ordered.map((span) => span.startedAt + span.durationMs)
    const error = ordered.find((span) => span.error)?.error ?? null
    traces.push({
      traceId,
      name: root?.name ?? 'unknown',
      route: root?.route ?? '/',
      startedAt,
      durationMs: Math.max(...ends) - startedAt,
      status: ordered.some((span) => span.status === 'error') ? 'error' : 'ok',
      spans: ordered.length,
      statements: ordered.filter((span) => span.kind === 'sql').length,
      error
    })
  }

  return traces.sort((a, b) => b.startedAt - a.startedAt)
}

/** `/masters/accounts` becomes `Masters · Accounts`, `/` becomes `Home`. */
export function routeLabel(route: string): string {
  const parts = route.split('/').filter(Boolean)
  if (parts.length === 0) return 'Home'
  return parts
    .map((part) => (/^\d+$/.test(part) ? `#${part}` : part.replace(/-/g, ' ')))
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' · ')
}

/**
 * Turns traces into the bursts a person thinks in.
 *
 * A new group starts when the screen changes, or when the gap since the previous
 * call is long enough that it was a separate action. Both rules are cheap and
 * explain themselves; neither needs the renderer to announce a navigation.
 */
export function groupTraces(traces: TraceSummary[], gapMs = GROUP_GAP_MS): CallGroup[] {
  const ordered = [...traces].sort((a, b) => a.startedAt - b.startedAt)
  const groups: CallGroup[] = []
  let current: CallGroup | null = null
  let lastEnd = 0

  for (const trace of ordered) {
    const route = trace.route || '/'
    const idle = trace.startedAt - lastEnd > gapMs
    if (!current || current.route !== route || idle) {
      current = {
        id: `${route}:${trace.startedAt}`,
        route,
        label: routeLabel(route),
        startedAt: trace.startedAt,
        durationMs: 0,
        status: 'ok',
        statements: 0,
        colorIndex: groups.length,
        traces: []
      }
      groups.push(current)
    }

    current.traces.push(trace)
    current.durationMs = Math.max(
      current.durationMs,
      trace.startedAt + trace.durationMs - current.startedAt
    )
    current.statements += trace.statements
    if (trace.status === 'error') current.status = 'error'
    lastEnd = Math.max(lastEnd, trace.startedAt + trace.durationMs)
  }

  return groups
}

/**
 * Builds the call tree for one trace.
 *
 * A span whose parent is missing from the trace becomes a root instead of being
 * dropped: a partial capture still shows what ran.
 */
export function buildTree(spans: SpanRecord[]): SpanNode[] {
  const nodes = new Map<string, SpanNode>()
  for (const span of spans) {
    nodes.set(span.id, { ...span, depth: 0, children: [] })
  }

  const roots: SpanNode[] = []
  for (const node of nodes.values()) {
    const parent = node.parentId ? nodes.get(node.parentId) : undefined
    if (parent) parent.children.push(node)
    else roots.push(node)
  }

  const order = (a: SpanNode, b: SpanNode): number => byStart(a, b)
  const walk = (node: SpanNode, depth: number): void => {
    node.depth = depth
    node.children.sort(order)
    for (const child of node.children) walk(child, depth + 1)
  }
  roots.sort(order)
  for (const root of roots) walk(root, 0)
  return roots
}

/** Depth-first order, the order the tree renders and the arrow keys move in. */
export function flattenTree(nodes: SpanNode[]): SpanNode[] {
  const out: SpanNode[] = []
  const walk = (node: SpanNode): void => {
    out.push(node)
    for (const child of node.children) walk(child)
  }
  for (const node of nodes) walk(node)
  return out
}

export interface Bar {
  span: SpanRecord
  /** 0–1 offset inside the trace. */
  left: number
  /** 0–1 width, floored so a sub-millisecond span stays visible. */
  width: number
}

/** Positions spans on a shared time axis for the waterfall. */
export function waterfall(spans: SpanRecord[]): { bars: Bar[]; total: number } {
  if (spans.length === 0) return { bars: [], total: 0 }
  const start = Math.min(...spans.map((span) => span.startedAt))
  const end = Math.max(...spans.map((span) => span.startedAt + span.durationMs))
  const total = Math.max(end - start, 0.5)
  const bars = [...spans].sort(byStart).map((span) => {
    const left = (span.startedAt - start) / total
    const width = Math.max(span.durationMs / total, 0.004)
    return { span, left: Math.min(left, 0.996), width: Math.min(width, 1 - Math.min(left, 0.996)) }
  })
  return { bars, total }
}

export function formatMs(ms: number): string {
  if (!Number.isFinite(ms)) return '—'
  if (ms < 1) return `${Math.round(ms * 1000)} µs`
  if (ms < 1000) return `${ms < 10 ? ms.toFixed(2) : ms.toFixed(1)} ms`
  return `${(ms / 1000).toFixed(2)} s`
}

/** A signed duration, for a diff. Unchanged work says so in words. */
export function formatMsDelta(ms: number): string {
  if (!Number.isFinite(ms)) return '—'
  if (Math.abs(ms) < 0.005) return 'no change'
  return `${ms > 0 ? '+' : '-'}${formatMs(Math.abs(ms))}`
}

/** A signed percentage, or an em dash when there is no baseline to divide by. */
export function formatPercentDelta(percent: number | null): string {
  if (percent === null || !Number.isFinite(percent)) return '—'
  if (Math.abs(percent) < 0.05) return '0%'
  const rounded = Math.abs(percent) >= 100 ? Math.round(percent) : Math.round(percent * 10) / 10
  return `${rounded > 0 ? '+' : ''}${rounded}%`
}

export type DiffPresence = 'both' | 'added' | 'removed'

/**
 * One line of a pinned-versus-selected trace diff.
 *
 * Spans line up by name and depth, never by id: ids are minted per capture and
 * carry no meaning across two runs. The ordinal inside `key` keeps two identical
 * statements at the same depth on separate rows instead of collapsing them.
 */
export interface SpanDiffRow {
  key: string
  name: string
  depth: number
  side: SpanSide
  kind: SpanKind
  /** `added` means only the selected trace has it, `removed` only the pinned one. */
  presence: DiffPresence
  pinned: SpanRecord | null
  current: SpanRecord | null
  deltaMs: number | null
  /** Null when there is no pinned baseline, so a new span is not "100% slower". */
  deltaPercent: number | null
}

interface IdentifiedSpan {
  key: string
  node: SpanNode
}

function identified(spans: SpanRecord[]): IdentifiedSpan[] {
  const seen = new Map<string, number>()
  return flattenTree(buildTree(spans)).map((node) => {
    const base = `${node.depth}|${node.name}`
    const ordinal = seen.get(base) ?? 0
    seen.set(base, ordinal + 1)
    return { key: `${base}|${ordinal}`, node }
  })
}

/**
 * Lines two captures of the same channel up row by row.
 *
 * The pinned trace is the baseline. Rows keep its order; spans only the
 * selected trace has follow, so a reader sees the old shape first and the
 * additions after it rather than hunting through an interleaved list.
 */
export function diffSpans(pinned: SpanRecord[], current: SpanRecord[]): SpanDiffRow[] {
  const before = identified(pinned)
  const after = identified(current)
  const afterByKey = new Map(after.map((entry) => [entry.key, entry.node]))
  const matched = new Set<string>()
  const rows: SpanDiffRow[] = []

  const rowOf = (key: string, left: SpanNode | null, right: SpanNode | null): SpanDiffRow => {
    const deltaMs = left && right ? right.durationMs - left.durationMs : null
    return {
      key,
      name: (right ?? left)?.name ?? 'unknown',
      depth: (right ?? left)?.depth ?? 0,
      side: (right ?? left)?.side ?? 'renderer',
      kind: (right ?? left)?.kind ?? 'rpc',
      presence: left && right ? 'both' : right ? 'added' : 'removed',
      pinned: left,
      current: right,
      deltaMs,
      deltaPercent:
        left && right && left.durationMs > 0 ? (deltaMs! / left.durationMs) * 100 : null
    }
  }

  for (const entry of before) {
    const match = afterByKey.get(entry.key) ?? null
    if (match) matched.add(entry.key)
    rows.push(rowOf(entry.key, entry.node, match))
  }
  for (const entry of after) {
    if (!matched.has(entry.key)) rows.push(rowOf(entry.key, null, entry.node))
  }
  return rows
}

export function formatClock(startedAt: number): string {
  const date = new Date(startedAt)
  const pad = (value: number, size = 2): string => String(value).padStart(size, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(
    date.getMilliseconds(),
    3
  )}`
}

/** A one-line JSON preview for a tree row. */
export function preview(value: unknown, max = 90): string {
  if (value === null || value === undefined) return '—'
  let text: string
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value)
  } catch {
    text = String(value)
  }
  if (!text) return '—'
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/** Pretty JSON for the inspector, never throwing on a cyclic value. */
export function pretty(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  try {
    return JSON.stringify(value, null, 2) ?? String(value)
  } catch {
    return String(value)
  }
}

/** The SQL statements of one trace, in the order they ran. */
export function statementsOf(spans: SpanRecord[]): { span: SpanRecord; sql: string }[] {
  return spans
    .filter((span) => span.kind === 'sql')
    .sort(byStart)
    .map((span) => ({
      span,
      sql: (span.input as { sql?: string } | undefined)?.sql ?? preview(span.input, 400)
    }))
}
