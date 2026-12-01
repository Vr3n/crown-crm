import { invoke } from '@tauri-apps/api/core'
import type { QueryClient } from '@tanstack/react-query'
import { installDebugSink, type DebugError, type DebugSink, type SpanHandle } from './hooks'
import type { CacheEvent, SpanRecord } from './model'

/**
 * The app window's half of the debugger: a producer, nothing else.
 *
 * Loaded only when `import.meta.env.DEV` is true, so none of this ships. It
 * captures three things and hands all of them to the backend, which owns the
 * trace store:
 *
 * 1. Every RPC call, with the exact argument list, the unwrapped result or
 *    error, and the JS stack that led there.
 * 2. Every TanStack query and mutation, as a work span that parents the calls it
 *    started, and every cache change, which is where renderer data comes from.
 * 3. (The backend adds its own command and SQL spans.)
 *
 * Nothing is kept in memory here. The debugger is a second window with its own
 * JS context, so the only shared state is the backend.
 */

const FLUSH_DELAY_MS = 200
const FLUSH_BATCH = 200
const STACK_FRAMES = 12

interface Pending {
  id: string
  channel: string
  traceId: string
  parentId: string | null
  args: unknown[]
  startedAt: number
  t0: number
  stack: string[]
  route: string
}

interface Work {
  id: string
  name: string
  input: unknown
  startedAt: number
  t0: number
  route: string
  /** Decided by the first call the work caused, so the span joins that trace. */
  traceId: string | null
}

const pending = new Map<string, Pending>()
const openWork = new Map<string, Work>()
let currentWork: Work | null = null
const spanQueue: SpanRecord[] = []
const cacheQueue: CacheEvent[] = []
let timer: ReturnType<typeof setTimeout> | null = null
let spanSeq = 0
let workSeq = 0
let cacheSeq = 0

function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

/**
 * The screen the call was made from.
 *
 * Read from the hash router directly rather than threaded through React: it is
 * already the current value at the moment of the call, it costs nothing, and it
 * is what lets the debugger group a navigation's burst of queries together.
 */
function currentRoute(): string {
  const hash = typeof window === 'undefined' ? '' : window.location.hash
  return hash.startsWith('#/') ? hash.slice(1) : '/'
}

/**
 * The JS call stack, minus the capture machinery itself.
 *
 * The first kept frame is `call` in `api/index.ts`, so the row starts at the
 * boundary and ends at the component or query that asked for the data.
 */
function captureStack(): string[] {
  const stack = new Error().stack
  if (!stack) return []
  return stack
    .split('\n')
    .slice(1)
    .map((line) => line.trim().replace(/^at\s+/, ''))
    .filter((line) => line.length > 0 && !line.includes('/debug/'))
    .slice(0, STACK_FRAMES)
}

function scheduleFlush(): void {
  if (!isTauri() || timer) return
  timer = setTimeout(() => {
    timer = null
    void flush()
  }, FLUSH_DELAY_MS)
}

async function flush(): Promise<void> {
  if (!isTauri()) return
  const spans = spanQueue.splice(0, FLUSH_BATCH)
  const cache = cacheQueue.splice(0, FLUSH_BATCH)
  try {
    if (spans.length > 0) await invoke('debug_record', { records: spans })
    if (cache.length > 0) await invoke('debug_cache', { records: cache })
  } catch {
    // A dev tool must never break the app it is observing.
  }
  if (spanQueue.length > 0 || cacheQueue.length > 0) scheduleFlush()
}

const sink: DebugSink = {
  beginCall(channel, args, traceId): SpanHandle {
    const id = `r${++spanSeq}`
    const parent = currentWork
    if (parent) parent.traceId ??= traceId
    pending.set(id, {
      id,
      channel,
      traceId,
      parentId: parent?.id ?? null,
      args,
      startedAt: Date.now(),
      t0: performance.now(),
      stack: captureStack(),
      route: currentRoute()
    })
    return { id }
  },

  endCall(handle, data, error: DebugError | null): void {
    const entry = pending.get(handle.id)
    if (!entry) return
    pending.delete(handle.id)
    spanQueue.push({
      id: entry.id,
      traceId: entry.traceId,
      parentId: entry.parentId,
      side: 'renderer',
      kind: 'rpc',
      name: entry.channel,
      startedAt: entry.startedAt,
      durationMs: performance.now() - entry.t0,
      status: error ? 'error' : 'ok',
      input: { args: entry.args },
      output: error ? null : data,
      error: error ?? null,
      stack: entry.stack,
      route: entry.route
    })
    scheduleFlush()
  },

  beginWork(name, input): SpanHandle {
    const id = `w${++workSeq}`
    openWork.set(id, {
      id,
      name,
      input,
      startedAt: Date.now(),
      t0: performance.now(),
      route: currentRoute(),
      traceId: null
    })
    return { id }
  },

  endWork(handle, error: DebugError | null): void {
    const entry = openWork.get(handle.id)
    openWork.delete(handle.id)
    // A query that never touched the app had nothing to show: a cache hit is
    // not a call, and a span with no children would only add noise to the list.
    if (!entry || !entry.traceId) return
    spanQueue.push({
      id: entry.id,
      traceId: entry.traceId,
      parentId: null,
      side: 'renderer',
      kind: 'query',
      name: entry.name,
      startedAt: entry.startedAt,
      durationMs: performance.now() - entry.t0,
      status: error ? 'error' : 'ok',
      input: entry.input,
      output: null,
      error: error ?? null,
      stack: [],
      route: entry.route
    })
    scheduleFlush()
  },

  withinWork<T>(handle, fn: () => T): T {
    const entry = openWork.get(handle.id)
    if (!entry) return fn()
    const previous = currentWork
    currentWork = entry
    try {
      return fn()
    } finally {
      currentWork = previous
    }
  }
}

function readAction(action: unknown): string | undefined {
  if (action && typeof action === 'object' && 'type' in action) {
    const type = (action as { type: unknown }).type
    return typeof type === 'string' ? type : undefined
  }
  return undefined
}

/** A manual cache write can share the `success` action type with a real fetch. */
function isManual(action: unknown): boolean {
  return (
    !!action &&
    typeof action === 'object' &&
    'manual' in action &&
    (action as { manual?: unknown }).manual === true
  )
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  return typeof error === 'string' ? error : 'unknown error'
}

function record(event: Omit<CacheEvent, 'id' | 'at'>): void {
  cacheQueue.push({ ...event, id: `c${++cacheSeq}`, at: Date.now() })
  scheduleFlush()
}

/**
 * Fetch timings for cache events.
 *
 * TanStack reports lifecycle changes, not durations. A `fetch` (or a `pending`
 * mutation) stamps the clock and the settle reads it back, which is the only
 * honest source for the heat on the Cache tab. Events that carry no fetch, such
 * as a manual `setData`, get no duration and render their timestamp plain.
 */
const timings = new Map<string, number>()
const TIMING_LIMIT = 400

function startTiming(id: string): void {
  if (timings.size >= TIMING_LIMIT) timings.clear()
  timings.set(id, performance.now())
}

function stopTiming(id: string): number | undefined {
  const t0 = timings.get(id)
  if (t0 === undefined) return undefined
  timings.delete(id)
  return performance.now() - t0
}

/**
 * Query and mutation cache events. TanStack already publishes these; nothing in
 * a feature file needs to change for the debugger to see the data layer.
 */
function watchCaches(client: QueryClient): void {
  client.getQueryCache().subscribe((event) => {
    const { query } = event
    const action = ('action' in event ? readAction(event.action) : undefined) ?? event.type
    const timing = `q:${query.queryHash}`
    if (action === 'fetch') startTiming(timing)
    const manual = 'action' in event && isManual(event.action)
    const durationMs =
      action === 'error' || (action === 'success' && !manual) ? stopTiming(timing) : undefined
    record({
      kind: 'query',
      action,
      key: query.queryHash,
      status: query.state.status,
      data: event.type === 'removed' ? undefined : query.state.data,
      error: query.state.error ? messageOf(query.state.error) : undefined,
      durationMs
    })
  })

  client.getMutationCache().subscribe((event) => {
    if (!('mutation' in event) || !event.mutation) return
    const { mutation } = event
    const key = mutation.options.mutationKey
    const action = ('action' in event ? readAction(event.action) : undefined) ?? event.type
    const timing = `m:${mutation.mutationId}`
    if (action === 'pending') startTiming(timing)
    const durationMs = action === 'success' || action === 'error' ? stopTiming(timing) : undefined
    record({
      kind: 'mutation',
      action,
      key: key ? JSON.stringify(key) : 'mutation',
      status: mutation.state.status,
      data: mutation.state.data,
      error: mutation.state.error ? messageOf(mutation.state.error) : undefined,
      variables: mutation.state.variables,
      durationMs
    })
  })
}

/** Wires every capture point. Returns a teardown used by tests and hot reload. */
export function installDebugCapture(client: QueryClient): () => void {
  installDebugSink(sink)
  watchCaches(client)

  const onUnload = (): void => {
    void flush()
  }
  window.addEventListener('beforeunload', onUnload)

  return () => {
    installDebugSink(null)
    window.removeEventListener('beforeunload', onUnload)
    currentWork = null
    openWork.clear()
    timings.clear()
  }
}
