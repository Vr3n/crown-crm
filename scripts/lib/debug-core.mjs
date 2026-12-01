/**
 * Pure helpers for the trace tools (`scripts/debug.mjs`, `scripts/debug-mcp.mjs`).
 *
 * The JSONL record written by `src-tauri/src/debug/live.rs` is the contract:
 *
 *   { id, traceId, parentId, side, kind, name, startedAt, durationMs,
 *     status, input, output, error }
 *
 * A span is one node. A trace is every span that shares a `traceId`. The tree
 * comes from `parentId`. Nothing here knows about React or Rust, so the same
 * functions serve the CLI, the MCP server and the tests.
 */

import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseSince, resolveLogDir } from './logs-core.mjs'

export function isTraceFileName(name) {
  return /^debug-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)
}

/** Parse a trace file, skipping blank and half-written lines. */
export function parseTraceLines(text) {
  const spans = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const span = JSON.parse(trimmed)
      if (span && typeof span === 'object' && typeof span.traceId === 'string') {
        spans.push(span)
      }
    } catch {
      // The last line of a live file may be mid-write.
    }
  }
  return spans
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
    const root = ordered.find((span) => span.side === 'renderer') ?? ordered[0]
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

export function filterSpans(spans, options = {}) {
  const since = parseSince(options.since)
  const query = options.query ? String(options.query).toLowerCase() : ''
  return spans.filter((span) => {
    if (since && (span.startedAt ?? 0) < since) return false
    if (options.kind && span.kind !== options.kind) return false
    if (options.side && span.side !== options.side) return false
    if (options.status && span.status !== options.status) return false
    if (options.channel && span.name !== options.channel) return false
    if (query && !JSON.stringify(span).toLowerCase().includes(query)) return false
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
