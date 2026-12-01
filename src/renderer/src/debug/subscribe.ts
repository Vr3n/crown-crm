import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { addCacheEvent, addSpan } from './store'
import type { CacheEvent, SpanRecord } from './model'

/**
 * The debugger window's connection to the trace stream.
 *
 * It is a separate webview from the app, so it shares no memory with the code
 * that produced the spans. Everything arrives through the backend: `debug_recent`
 * for what already happened, then `debug:span` / `debug:cache` events for what
 * happens next. Subscribing before the backfill closes the gap between the two.
 */

function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

export async function connectDebugStream(): Promise<() => void> {
  if (!isTauri()) return () => undefined

  const stops: Array<() => void> = []
  stops.push(await listen<SpanRecord>('debug:span', (event) => addSpan(event.payload)))
  stops.push(await listen<CacheEvent>('debug:cache', (event) => addCacheEvent(event.payload)))

  const recent = await invoke<{ spans: SpanRecord[]; cache: CacheEvent[] }>('debug_recent')
  for (const span of recent.spans) addSpan(span)
  for (const event of recent.cache) addCacheEvent(event)

  return () => {
    for (const stop of stops) stop()
  }
}
