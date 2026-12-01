/**
 * Pure helpers for the trace tools (`scripts/debug.mjs`, `scripts/debug-mcp.mjs`).
 *
 * The JSONL record written by `src-tauri/src/debug/live.rs` is the contract:
 *
 *   { id, traceId, parentId, side, kind, name, startedAt, durationMs,
 *     status, input, output, error }
 *
 * One file holds up to three kinds of line, each told apart by `type`:
 *
 *   { type: 'header', format, mode: 'full' | 'shapes', at }   once per run
 *   { type: 'cache', id, at, kind, action, key, status }      cache events
 *   { traceId, ... }                                           a span
 *
 * `mode` is how much of a payload the file keeps. `shapes` means every value
 * was replaced with a structural marker, so a payload is structure and types,
 * never data. Spans and cache lines after a header carry that mode as
 * `traceMode`; a line from an older file has neither.
 *
 * A span is one node. A trace is every span that shares a `traceId`. The tree
 * comes from `parentId`. Nothing here knows about React or Rust, so the same
 * functions serve the CLI, the MCP server and the tests.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseSince, resolveLogDir } from './logs-core.mjs'

export const TRACE_MODE_FULL = 'full'
export const TRACE_MODE_SHAPES = 'shapes'

export function isTraceFileName(name) {
  return /^debug-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)
}

/**
 * Parse one trace file into its header, spans and cache lines, skipping blank
 * and half-written lines. The active header applies to the lines under it, so a
 * file appended to by two runs reports each run's mode on its own lines.
 */
export function parseTraceText(text) {
  const spans = []
  const cache = []
  let header = null
  let mode = null

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let record
    try {
      record = JSON.parse(trimmed)
    } catch {
      // The last line of a live file may be mid-write.
      continue
    }
    if (!record || typeof record !== 'object') continue

    if (record.type === 'header') {
      header = record
      mode = typeof record.mode === 'string' ? record.mode : null
      continue
    }
    if (record.type === 'cache') {
      if (mode) record.traceMode = mode
      cache.push(record)
      continue
    }
    if (typeof record.traceId === 'string') {
      if (mode) record.traceMode = mode
      spans.push(record)
    }
  }

  return { header, mode, spans, cache }
}

/** Parse a trace file's spans, skipping the header and cache lines. */
export function parseTraceLines(text) {
  return parseTraceText(text).spans
}

/** Every trace file in a directory, parsed once. The CLI and MCP share this. */
export function readTraceStore(dir) {
  const spans = []
  const cache = []
  const headers = []
  const files = existsSync(dir) ? readdirSync(dir).filter(isTraceFileName).sort() : []
  for (const name of files) {
    const parsed = parseTraceText(readFileSync(join(dir, name), 'utf8'))
    spans.push(...parsed.spans)
    cache.push(...parsed.cache)
    if (parsed.header) headers.push({ ...parsed.header, file: name })
  }
  return { dir, files, spans, cache, headers }
}

/** The modes the parsed lines were written in, newest file last. */
export function payloadModes(spans) {
  return [...new Set(spans.map((span) => span.traceMode).filter(Boolean))].sort()
}

export function isShapesOnly(spans) {
  const modes = payloadModes(spans)
  return modes.length > 0 && modes.every((mode) => mode === TRACE_MODE_SHAPES)
}

/**
 * Trace files live beside the logs, in the same per-build data directory. A
 * debug build and an installed release never share one, so the profile matters.
 */
export function resolveTraceDir({ dir, env = process.env, profile = 'auto' } = {}) {
  if (dir) return resolve(dir)
  return resolveLogDir({ env, profile })
}

export function byStart(a, b) {
  return (a.startedAt ?? 0) - (b.startedAt ?? 0) || String(a.id).localeCompare(String(b.id))
}

/** One row per trace, newest first. */
export function indexTraces(spans) {
  const groups = new Map()
  for (const span of spans) {
    const list = groups.get(span.traceId)
    if (list) list.push(span)
    else groups.set(span.traceId, [span])
  }

  const traces = []
  for (const [traceId, list] of groups) {
    const ordered = [...list].sort(byStart)
    // Name the trace after the RPC channel. A query span opens the trace now,
    // and its name is a cache key: `accounts:groups` is what a person reads.
    const root =
      ordered.find((span) => span.side === 'renderer' && span.kind === 'rpc') ??
      ordered.find((span) => span.side === 'renderer') ??
      ordered[0]
    const startedAt = ordered[0].startedAt ?? 0
    const ends = ordered.map((span) => (span.startedAt ?? 0) + (span.durationMs ?? 0))
    const failed = ordered.filter((span) => span.status === 'error')
    traces.push({
      traceId,
      name: root?.name ?? 'unknown',
      startedAt,
      durationMs: Math.max(...ends) - startedAt,
      status: failed.length > 0 ? 'error' : 'ok',
      spans: ordered.length,
      statements: ordered.filter((span) => span.kind === 'sql').length,
      error: failed[0]?.error ?? null
    })
  }
  return traces.sort((a, b) => b.startedAt - a.startedAt)
}

/** The call tree for one trace. A missing parent makes a root, never a drop. */
export function buildTraceTree(spans) {
  const nodes = new Map()
  for (const span of spans) nodes.set(span.id, { ...span, depth: 0, children: [] })

  const roots = []
  for (const node of nodes.values()) {
    const parent = node.parentId ? nodes.get(node.parentId) : undefined
    if (parent) parent.children.push(node)
    else roots.push(node)
  }

  const walk = (node, depth) => {
    node.depth = depth
    node.children.sort(byStart)
    for (const child of node.children) walk(child, depth + 1)
  }
  roots.sort(byStart)
  for (const root of roots) walk(root, 0)
  return roots
}

export function flattenTrace(nodes) {
  const out = []
  const walk = (node) => {
    out.push(node)
    for (const child of node.children) walk(child)
  }
  for (const node of nodes) walk(node)
  return out
}

/** Spans for one trace, ordered as they ran. */
export function traceSpans(spans, traceId) {
  return spans.filter((span) => span.traceId === traceId).sort(byStart)
}

/** Every statement in a trace with its expanded parameters, in order. */
export function statementsOf(spans, traceId) {
  return traceSpans(spans, traceId)
    .filter((span) => span.kind === 'sql')
    .map((span) => ({
      id: span.id,
      durationMs: span.durationMs,
      sql: span.input?.sql ?? null
    }))
}

/**
 * The window a trace occupied, from its first span's start to its last span's
 * end. Cache events are placed inside this window by time; they carry no trace
 * id of their own, so "during" is the strongest claim the data supports.
 */
export function traceWindow(spans, traceId) {
  const list = traceSpans(spans, traceId)
  if (list.length === 0) return null
  const startedAt = Math.min(...list.map((span) => span.startedAt ?? 0))
  const endedAt = Math.max(...list.map((span) => (span.startedAt ?? 0) + (span.durationMs ?? 0)))
  return { traceId, startedAt, endedAt, durationMs: endedAt - startedAt }
}

/**
 * How far past the end of a trace to look for cache events.
 *
 * A renderer span ends when the RPC promise resolves. TanStack writes the cache
 * a tick or two later, so a strict window misses the `success` event that put
 * the data on screen. The tail is short enough to stay inside one user action
 * (the group gap is 1200ms) and is reported, so nothing is hidden.
 */
export const CACHE_TAIL_MS = 50

/** Cache events inside a window, oldest first. `tailMs` extends the end. */
export function cacheDuring(window, cache, tailMs = 0) {
  if (!window) return []
  const from = window.startedAt
  const to = window.endedAt + tailMs
  return cache
    .filter((event) => (event.at ?? 0) >= from && (event.at ?? 0) <= to)
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0) || String(a.id).localeCompare(String(b.id)))
}

export function cacheKeyLabel(key) {
  if (typeof key === 'string') return key
  if (key && typeof key === 'object' && typeof key.$str === 'number') {
    return `[redacted ${key.$str} chars]`
  }
  return key === undefined || key === null ? '' : JSON.stringify(key)
}

/** One cache line for the terminal. */
export function formatCacheEvent(event) {
  const time = formatClock(event.at ?? 0)
  return `${time}  ${String(event.kind ?? '?').padEnd(8)} ${String(event.action ?? '?').padEnd(
    12
  )} ${String(event.status ?? '?').padEnd(10)} ${cacheKeyLabel(event.key)}`.trimEnd()
}

function matchesQuery(span, query) {
  const { traceMode, ...rest } = span
  return JSON.stringify(rest).toLowerCase().includes(query)
}

export function filterSpans(spans, options = {}) {
  const since = parseSince(options.since)
  const query = options.query ? String(options.query).toLowerCase() : ''
  return spans.filter((span) => {
    if (since && (span.startedAt ?? 0) < since) return false
    if (options.kind && span.kind !== options.kind) return false
    if (options.side && span.side !== options.side) return false
    if (options.status && span.status !== options.status) return false
    if (options.channel && span.name !== options.channel) return false
    if (query && !matchesQuery(span, query)) return false
    return true
  })
}

export function formatMs(ms) {
  if (!Number.isFinite(ms)) return '—'
  if (ms < 1) return `${Math.round(ms * 1000)}µs`
  if (ms < 1000) return `${ms < 10 ? ms.toFixed(2) : ms.toFixed(1)}ms`
  return `${(ms / 1000).toFixed(2)}s`
}

export function formatClock(startedAt) {
  const date = new Date(startedAt)
  const pad = (value, size = 2) => String(value).padStart(size, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(
    date.getMilliseconds(),
    3
  )}`
}

/** The tree as plain text, one span per line, with box-drawing branches. */
export function renderTree(spans, options = {}) {
  const nodes = buildTraceTree(spans)
  const lines = []
  const walk = (node, prefix, isLast) => {
    const branch = prefix === '' ? '' : isLast ? '└─ ' : '├─ '
    const label = `${node.side === 'backend' ? 'rust' : 'ui'} ${node.kind}`
    lines.push(
      `${prefix}${branch}${label.padEnd(12)} ${formatMs(node.durationMs).padStart(8)}  ${
        node.status === 'error' ? '✗ ' : ''
      }${node.name}`
    )
    // Children sit under the branch that introduced them: `│  ` while a later
    // sibling is still to come, blank once the parent is the last of its group.
    const childPrefix = prefix + (isLast ? '   ' : '│  ')
    if (options.payloads) {
      if (node.input !== undefined && node.input !== null) {
        lines.push(`${childPrefix}   input  ${oneLine(node.input)}`)
      }
      if (node.output !== undefined && node.output !== null) {
        lines.push(`${childPrefix}   output ${oneLine(node.output)}`)
      }
      if (node.error) {
        lines.push(
          `${childPrefix}   error  ${node.error.code ?? 'ERROR'} ${node.error.message ?? ''}`
        )
      }
    }
    node.children.forEach((child, index) =>
      walk(child, childPrefix, index === node.children.length - 1)
    )
  }
  nodes.forEach((node, index) => walk(node, '', index === nodes.length - 1))
  return lines.join('\n')
}

function oneLine(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  const flat = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  return flat.length > 200 ? `${flat.slice(0, 199)}…` : flat
}

/** The one-line trace summary the CLI and MCP list use. */
export function formatTrace(trace) {
  return `${formatClock(trace.startedAt)}  ${formatMs(trace.durationMs).padStart(8)}  ${
    trace.status === 'error' ? '✗' : ' '
  } ${trace.name.padEnd(38)} ${String(trace.statements).padStart(3)}sql  ${trace.traceId}`
}
