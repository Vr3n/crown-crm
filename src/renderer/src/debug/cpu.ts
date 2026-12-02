/**
 * CPU profile analysis for the debugger window.
 *
 * The Chrome DevTools Protocol returns two things: a call tree (each node is a
 * function and its children are the functions it called) and a flat list of
 * samples with the time between them. The tree gives the stack; the samples
 * give when each stack top was running.
 *
 * That is enough to reconstruct the flame chart the original profile was
 * recorded from, without a charting dependency. Everything here is pure and
 * testable: the component only paints the result.
 */

export interface CpuCallFrame {
  functionName: string
  scriptId?: string
  url: string
  lineNumber: number
  columnNumber: number
}

export interface CpuNode {
  id: number
  callFrame: CpuCallFrame
  hitCount?: number
  children?: number[]
}

export interface CpuProfile {
  nodes: CpuNode[]
  startTime: number
  endTime: number
  samples?: number[]
  timeDeltas?: number[]
}

/** What `debug_cpu_stop` returns. */
export interface CpuRecording {
  profile: CpuProfile
  startedAt: number
  durationMs: number
  samplingIntervalUs: number
  /** Where the backend wrote the profile for the CLI and MCP tools. */
  savedTo?: string
}

/** What `debug_cpu_status` returns. */
export interface CpuStatus {
  recording: boolean
  startedAt: number | null
  samplingIntervalUs: number
}

/**
 * The four things a main thread does, plus the roots that are not work.
 *
 * `native` is the browser's own work — style, layout, paint and built-in
 * functions. On this app it is often the real cost of a large table, so it is
 * kept beside JavaScript rather than hidden with it.
 */
export type FrameCategory = 'js' | 'native' | 'gc' | 'idle' | 'other'

export const CATEGORY_COLOR: Record<FrameCategory, string> = {
  js: 'var(--primary)',
  native: 'var(--chart-2)',
  gc: 'var(--warning)',
  idle: 'var(--muted)',
  other: 'var(--muted-foreground)'
}

export const CATEGORY_LABEL: Record<FrameCategory, string> = {
  js: 'JavaScript',
  native: 'Native',
  gc: 'Garbage collection',
  idle: 'Idle',
  other: 'Other'
}

export interface FlameFrame {
  nodeId: number
  /** The stable identity of a function across call sites. */
  key: string
  name: string
  url: string
  line: number
  depth: number
  startMs: number
  durationMs: number
  category: FrameCategory
}

export interface SelfTimeRow {
  key: string
  name: string
  url: string
  line: number
  category: FrameCategory
  /** Time with this function at the top of the stack. */
  selfMs: number
  /** Time in this function and everything it called. */
  totalMs: number
  sampleCount: number
}

export interface CategoryTotals {
  jsMs: number
  nativeMs: number
  gcMs: number
  idleMs: number
  otherMs: number
}

export interface CpuAnalysis {
  durationMs: number
  sampleCount: number
  maxDepth: number
  categories: CategoryTotals
  frames: FlameFrame[]
  rows: SelfTimeRow[]
  /** The slowest self-time row, or null when nothing ran. */
  top: SelfTimeRow | null
  /** True when a cap was hit, so the view can say so instead of lying. */
  truncated: boolean
}

/** A 60s recording at 1ms is 60k samples. This cap is a guard, not a budget. */
export const MAX_SAMPLES = 200_000
/** A long recording can merge into more rectangles than a DOM should hold. */
export const MAX_FRAMES = 20_000

export function categoryOf(frame: CpuCallFrame): FrameCategory {
  const name = frame.functionName
  if (name === '(idle)') return 'idle'
  if (name === '(garbage collector)') return 'gc'
  if (name === '(program)') return 'native'
  if (name === '(root)' || name === '(unknown)') return 'other'
  if (frame.url) return 'js'
  // Built-ins such as Array.prototype.map have no script URL and no
  // parenthesised pseudo-name, so they are native engine work.
  if (name.startsWith('(')) return 'other'
  return 'native'
}

export function frameName(frame: CpuCallFrame): string {
  const name = frame.functionName?.trim()
  if (!name) return '(anonymous)'
  if (name === '(anonymous)') return '<anonymous>'
  return name
}

/**
 * A script URL is long enough to crowd out the function name. Strip the origin
 * and the cache-busting query, which are the same for every frame.
 */
export function shortUrl(url: string): string {
  if (!url) return ''
  let out = url.replace(/^https?:\/\/[^/]+\//, '').replace(/^webpack:\/\//, '')
  out = out.split('?')[0]
  if (out.startsWith('/')) out = out.slice(1)
  return out
}

export function functionKey(frame: CpuCallFrame): string {
  return `${frame.functionName}\u0000${frame.url}\u0000${frame.lineNumber}`
}

function emptyAnalysis(truncated = false): CpuAnalysis {
  return {
    durationMs: 0,
    sampleCount: 0,
    maxDepth: 0,
    categories: { jsMs: 0, nativeMs: 0, gcMs: 0, idleMs: 0, otherMs: 0 },
    frames: [],
    rows: [],
    top: null,
    truncated
  }
}

/**
 * Turn a raw profile into the three things the view needs: the flame chart,
 * the self-time table, and the category split.
 *
 * A frame is merged with the previous one at the same depth when it is the same
 * function and the two touch. That is what turns thousands of 1ms samples into
 * a few hundred rectangles, and it keeps a gap where the stack really did get
 * shallower instead of drawing a frame that was not on the stack.
 */
export function analyzeProfile(profile: CpuProfile | null | undefined): CpuAnalysis {
  if (!profile || !Array.isArray(profile.nodes) || profile.nodes.length === 0) {
    return emptyAnalysis()
  }

  const nodesById = new Map<number, CpuNode>()
  for (const node of profile.nodes) nodesById.set(node.id, node)

  const parentOf = new Map<number, number | null>()
  for (const node of profile.nodes) {
    for (const child of node.children ?? []) parentOf.set(child, node.id)
  }

  const samples = profile.samples ?? []
  const deltas = profile.timeDeltas ?? []
  const available = Math.min(samples.length, deltas.length)
  const count = Math.min(available, MAX_SAMPLES)
  const truncated = available > count

  // The stack of a node is stable for the whole profile, so cache it instead of
  // rebuilding a parent walk for every one of tens of thousands of samples.
  const stackCache = new Map<number, number[]>()
  const stackOf = (id: number): number[] | null => {
    const cached = stackCache.get(id)
    if (cached) return cached
    const chain: number[] = []
    const seen = new Set<number>()
    let current: number | undefined = id
    while (current !== undefined && !stackCache.has(current) && !seen.has(current)) {
      if (!nodesById.has(current)) return null
      seen.add(current)
      chain.push(current)
      current = parentOf.get(current) ?? undefined
    }
    const base = current !== undefined ? (stackCache.get(current) ?? []) : []
    const stack = [...base, ...chain.reverse()]
    stackCache.set(id, stack)
    return stack
  }

  const selfByNode = new Map<number, number>()
  const samplesByNode = new Map<number, number>()
  const frames: FlameFrame[] = []
  const lastAtDepth: FlameFrame[] = []
  let cursor = 0
  let maxDepth = 0

  for (let index = 0; index < count; index += 1) {
    const nodeId = samples[index]
    const deltaUs = deltas[index]
    if (!Number.isFinite(deltaUs) || deltaUs <= 0) continue

    const durationMs = deltaUs / 1000
    const startMs = cursor
    cursor += durationMs

    const stack = stackOf(nodeId)
    if (!stack || stack.length === 0) continue

    selfByNode.set(nodeId, (selfByNode.get(nodeId) ?? 0) + durationMs)
    samplesByNode.set(nodeId, (samplesByNode.get(nodeId) ?? 0) + 1)

    for (let depth = 0; depth < stack.length; depth += 1) {
      const node = nodesById.get(stack[depth])
      if (!node) continue
      const previous = lastAtDepth[depth]
      if (
        previous &&
        previous.nodeId === node.id &&
        Math.abs(previous.startMs + previous.durationMs - startMs) < 1e-6
      ) {
        previous.durationMs += durationMs
        continue
      }
      const frame: FlameFrame = {
        nodeId: node.id,
        key: functionKey(node.callFrame),
        name: frameName(node.callFrame),
        url: shortUrl(node.callFrame.url),
        line: node.callFrame.lineNumber >= 0 ? node.callFrame.lineNumber + 1 : 0,
        depth,
        startMs,
        durationMs,
        category: categoryOf(node.callFrame)
      }
      lastAtDepth[depth] = frame
      frames.push(frame)
      if (depth + 1 > maxDepth) maxDepth = depth + 1
    }
  }

  // Total time is self time plus every child, computed once. A cycle can only
  // come from a malformed profile; the guard returns what it has instead of
  // looping forever.
  const totalByNode = new Map<number, number>()
  const visiting = new Set<number>()
  const totalOf = (id: number): number => {
    const cached = totalByNode.get(id)
    if (cached !== undefined) return cached
    if (visiting.has(id)) return selfByNode.get(id) ?? 0
    visiting.add(id)
    let total = selfByNode.get(id) ?? 0
    for (const child of nodesById.get(id)?.children ?? []) total += totalOf(child)
    visiting.delete(id)
    totalByNode.set(id, total)
    return total
  }
  for (const node of profile.nodes) totalOf(node.id)

  const categories: CategoryTotals = { jsMs: 0, nativeMs: 0, gcMs: 0, idleMs: 0, otherMs: 0 }
  const rowByKey = new Map<string, SelfTimeRow>()

  for (const node of profile.nodes) {
    const selfMs = selfByNode.get(node.id) ?? 0
    const totalMs = totalByNode.get(node.id) ?? 0
    const sampleCount = samplesByNode.get(node.id) ?? 0
    const category = categoryOf(node.callFrame)

    if (selfMs > 0) {
      if (category === 'js') categories.jsMs += selfMs
      else if (category === 'native') categories.nativeMs += selfMs
      else if (category === 'gc') categories.gcMs += selfMs
      else if (category === 'idle') categories.idleMs += selfMs
      else categories.otherMs += selfMs
    }

    // The root and idle are part of the split, but not of "which function is
    // slow". Keeping them in the table would put `(root)` at 100% of total.
    if (node.callFrame.functionName === '(root)' || category === 'idle') continue
    if (selfMs === 0 && sampleCount === 0) continue

    const key = functionKey(node.callFrame)
    const existing = rowByKey.get(key)
    if (existing) {
      existing.selfMs += selfMs
      existing.totalMs += totalMs
      existing.sampleCount += sampleCount
    } else {
      rowByKey.set(key, {
        key,
        name: frameName(node.callFrame),
        url: shortUrl(node.callFrame.url),
        line: node.callFrame.lineNumber >= 0 ? node.callFrame.lineNumber + 1 : 0,
        category,
        selfMs,
        totalMs,
        sampleCount
      })
    }
  }

  const rows = [...rowByKey.values()].sort((a, b) => b.selfMs - a.selfMs)

  let renderedFrames = frames
  let capped = truncated
  if (frames.length > MAX_FRAMES) {
    renderedFrames = [...frames]
      .sort((a, b) => b.durationMs - a.durationMs)
      .slice(0, MAX_FRAMES)
      .sort((a, b) => a.startMs - b.startMs || a.depth - b.depth)
    capped = true
  }

  return {
    durationMs: cursor > 0 ? cursor : Math.max(0, (profile.endTime - profile.startTime) / 1000),
    sampleCount: count,
    maxDepth,
    categories,
    frames: renderedFrames,
    rows,
    top: rows[0] ?? null,
    truncated: capped
  }
}

/** A category as a share of the recorded time, for the stacked bar. */
export function categoryShare(analysis: CpuAnalysis): Array<{ category: FrameCategory; ms: number; share: number }> {
  const total = Math.max(analysis.durationMs, 0.0001)
  const entries: Array<[FrameCategory, number]> = [
    ['js', analysis.categories.jsMs],
    ['native', analysis.categories.nativeMs],
    ['gc', analysis.categories.gcMs],
    ['other', analysis.categories.otherMs],
    ['idle', analysis.categories.idleMs]
  ]
  return entries
    .filter(([, ms]) => ms > 0)
    .map(([category, ms]) => ({ category, ms, share: ms / total }))
}
