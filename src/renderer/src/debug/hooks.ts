/**
 * The seam between the RPC bridge and the debugger.
 *
 * This file is small on purpose and always compiled. `api/index.ts` calls
 * `beginCall` on every request; when no debug sink is installed — which is every
 * release build — it returns `null` and nothing else runs: no payload copy, no
 * stack capture, no JSON. The capture implementation itself lives in
 * `capture.ts`, which is only imported when `import.meta.env.DEV` is true.
 */

export interface SpanHandle {
  id: string
}

export interface DebugSink {
  beginCall(channel: string, args: unknown[], traceId: string): SpanHandle
  endCall(handle: SpanHandle, data: unknown, error: DebugError | null): void
}

export interface DebugError {
  code?: string
  message: string
}

let sink: DebugSink | null = null

export function installDebugSink(next: DebugSink | null): void {
  sink = next
}

export function beginCall(channel: string, args: unknown[], traceId: string): SpanHandle | null {
  return sink ? sink.beginCall(channel, args, traceId) : null
}

export function endCall(handle: SpanHandle | null, data: unknown, error: DebugError | null): void {
  if (handle) sink?.endCall(handle, data, error)
}
