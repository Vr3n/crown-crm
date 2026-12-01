import { useSyncExternalStore } from 'react'
import type { CacheEvent, SpanRecord } from './model'

/**
 * The live buffer the debugger window renders.
 *
 * An external store rather than React state: records arrive from the backend
 * over Tauri events, outside React's render cycle, and a buffer of a few
 * thousand should not re-render on every unrelated state change.
 *
 * Memory is bounded. The file is the durable record; this is only what the
 * window can show, and the oldest entries fall off first. Ids are tracked so the
 * backfill from `debug_recent` and the live event stream cannot double-count a
 * span that lands in both.
 */

const MAX_SPANS = 4000
const MAX_CACHE_EVENTS = 600

let spans: SpanRecord[] = []
let cacheEvents: CacheEvent[] = []
const spanIds = new Set<string>()
const cacheIds = new Set<string>()
let version = 0
let paused = false
const listeners = new Set<() => void>()

function emitChange(): void {
  version += 1
  for (const listener of listeners) listener()
}

export function subscribeDebug(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function debugVersion(): number {
  return version
}

export function addSpan(span: SpanRecord): void {
  if (paused || spanIds.has(span.id)) return
  spanIds.add(span.id)
  spans = [...spans, span]
  while (spans.length > MAX_SPANS) {
    const dropped = spans.shift()
    if (dropped) spanIds.delete(dropped.id)
  }
  emitChange()
}

export function addCacheEvent(event: CacheEvent): void {
  if (paused || cacheIds.has(event.id)) return
  cacheIds.add(event.id)
  cacheEvents = [...cacheEvents, event]
  while (cacheEvents.length > MAX_CACHE_EVENTS) {
    const dropped = cacheEvents.shift()
    if (dropped) cacheIds.delete(dropped.id)
  }
  emitChange()
}

export function listSpans(): SpanRecord[] {
  return spans
}

export function listCacheEvents(): CacheEvent[] {
  return cacheEvents
}

export function isPaused(): boolean {
  return paused
}

export function setPaused(next: boolean): void {
  paused = next
  emitChange()
}

export function clearDebug(): void {
  spans = []
  cacheEvents = []
  spanIds.clear()
  cacheIds.clear()
  emitChange()
}

/** Re-renders the caller whenever the buffer changes. */
export function useDebugVersion(): number {
  return useSyncExternalStore(subscribeDebug, debugVersion, debugVersion)
}

export function useSpans(): SpanRecord[] {
  useDebugVersion()
  return listSpans()
}

export function useCacheEvents(): CacheEvent[] {
  useDebugVersion()
  return listCacheEvents()
}
