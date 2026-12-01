/**
 * The seam between the RPC bridge and the debugger.
 *
 * This file is small on purpose and always compiled. `api/index.ts` calls
 * `beginCall` on every request; when no debug sink is installed — which is every
 * release build — it returns `null` and nothing else runs: no payload copy, no
 * stack capture, no JSON. The capture implementation itself lives in
 * `capture.ts`, which is only imported when `import.meta.env.DEV` is true.
 *
 * Work spans. A query or mutation opens a span around the function that caused
 * the call, so the trace reads query → RPC → command → SQL. Browsers have no
 * AsyncLocalStorage, so there is no safe "current span" across an `await`. The
 * contract is deliberately narrow: `withinWork` exposes the span only while the
 * wrapped function runs synchronously, which is the moment the RPC bridge mints
 * its span. Two queries in flight cannot cross-parent because no suspension can
 * interleave inside that window. A call made after the function awaits falls
 * back to a trace root, and the tree builder already handles that.
 */

export interface SpanHandle {
  id: string
}

export interface DebugSink {
  beginCall(channel: string, args: unknown[], traceId: string): SpanHandle
  endCall(handle: SpanHandle, data: unknown, error: DebugError | null): void
  beginWork(name: string, input: unknown): SpanHandle
  endWork(handle: SpanHandle, error: DebugError | null): void
  /** Runs `fn` with this span as the parent of any call it starts synchronously. */
  withinWork<T>(handle: SpanHandle, fn: () => T): T
}

export interface DebugError {
  code?: string
  message: string
}

let sink: DebugSink | null = null

export function installDebugSink(next: DebugSink | null): void {
  sink = next
}

/** True while the debugger is observing. Lets callers skip wrapping entirely. */
export function hasDebugSink(): boolean {
  return sink !== null
}

export function beginCall(channel: string, args: unknown[], traceId: string): SpanHandle | null {
  return sink ? sink.beginCall(channel, args, traceId) : null
}

export function endCall(handle: SpanHandle | null, data: unknown, error: DebugError | null): void {
  if (handle) sink?.endCall(handle, data, error)
}

/**
 * Opens a work span. The name and input are thunks so a release build formats
 * nothing: with no sink installed they are never called.
 */
export function beginWork(name: () => string, input: () => unknown): SpanHandle | null {
  return sink ? sink.beginWork(name(), input()) : null
}

export function endWork(handle: SpanHandle | null, error: DebugError | null): void {
  if (handle) sink?.endWork(handle, error)
}

export function withinWork<T>(handle: SpanHandle | null, fn: () => T): T {
  return handle && sink ? sink.withinWork(handle, fn) : fn()
}
