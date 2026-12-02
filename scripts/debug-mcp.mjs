#!/usr/bin/env node
/**
 * MCP server for the Crown Books data-flow debugger.
 *
 * Exposes the trace files as read-only tools, so an agent can answer "what did
 * that click actually do" without a person reading a panel. It is dependency
 * free: newline-delimited JSON-RPC 2.0 on stdio, as the MCP stdio transport
 * specifies.
 *
 * Register it with a client, for example:
 *
 *   {
 *     "mcpServers": {
 *       "crown-debug": {
 *         "command": "node",
 *         "args": ["scripts/debug-mcp.mjs"],
 *         "cwd": "<repo>/crm"
 *       }
 *     }
 *   }
 *
 * Pass `--dir <path>` or `--release` to read a different build's traces.
 * Nothing is ever written; every tool is a query over files the app produced.
 */

import { existsSync } from 'node:fs'
import {
  CACHE_TAIL_MS,
  cacheDuring,
  filterSpans,
  formatCacheEvent,
  formatClock,
  formatMs,
  formatTrace,
  indexTraces,
  isShapesOnly,
  payloadModes,
  readTraceStore,
  renderTree,
  resolveTraceDir,
  statementsOf,
  traceSpans,
  traceWindow
} from './lib/debug-core.mjs'
import { parseSince } from './lib/logs-core.mjs'
import {
  analyzeCpuProfile,
  cpuProfileSummary,
  formatCpuCategories,
  formatCpuListItem,
  formatCpuProfile,
  formatCpuRows,
  readCpuProfile,
  readCpuProfiles,
  resolveCpuDir
} from './lib/cpu-core.mjs'

const argv = process.argv.slice(2)
const dirFlag = argv.indexOf('--dir')
const profile = argv.includes('--release') ? 'release' : argv.includes('--dev') ? 'dev' : 'auto'
const dir = resolveTraceDir({
  dir: dirFlag >= 0 ? argv[dirFlag + 1] : undefined,
  profile
})

const SERVER_INFO = { name: 'crown-debug', version: '1.0.0' }

function readStore() {
  return readTraceStore(dir)
}

function text(value) {
  return [
    { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }
  ]
}

function empty(message) {
  return { content: text(message), isError: false }
}

const TOOLS = [
  {
    name: 'debug_traces',
    title: 'List traces',
    description:
      'List recent traces, newest first. A trace is one renderer call plus the backend command and SQL it caused. Use this first to find the trace you want.',
    inputSchema: {
      type: 'object',
      properties: {
        since: { type: 'string', description: 'Window such as 10m, 2h, 7d, or an ISO timestamp.' },
        channel: { type: 'string', description: 'Exact RPC channel, e.g. accounts:groups.' },
        errorsOnly: { type: 'boolean', description: 'Only traces that failed.' },
        limit: { type: 'integer', description: 'Rows to return. Default 30.' }
      }
    }
  },
  {
    name: 'debug_trace',
    title: 'Read one trace',
    description:
      'The full call tree for a trace: renderer call, Rust command, every SQL statement, with raw input and output for each span. This is the main tool for understanding what happened.',
    inputSchema: {
      type: 'object',
      properties: { traceId: { type: 'string', description: 'Trace id from debug_traces.' } },
      required: ['traceId']
    }
  },
  {
    name: 'debug_span',
    title: 'Read one span',
    description:
      'One span as raw JSON, including the full payload. Use when a tree line is not enough.',
    inputSchema: {
      type: 'object',
      properties: { spanId: { type: 'string', description: 'Span id from debug_trace.' } },
      required: ['spanId']
    }
  },
  {
    name: 'debug_sql',
    title: 'Statements for a trace',
    description:
      'Every SQL statement a trace ran, in order, with expanded parameters and timings. Use to see exactly what the database was asked.',
    inputSchema: {
      type: 'object',
      properties: { traceId: { type: 'string' } },
      required: ['traceId']
    }
  },
  {
    name: 'debug_cache',
    title: 'Cache events during a trace or window',
    description:
      'TanStack Query cache events (key, action, status) that happened during a trace, or during a time window. Cache events carry no trace id, so association is by time: these happened during the window, not necessarily because of it. Payloads are not stored in the file; use debug_trace for the data that was fetched.',
    inputSchema: {
      type: 'object',
      properties: {
        traceId: { type: 'string', description: 'Trace id from debug_traces. Preferred.' },
        since: {
          type: 'string',
          description: 'Window such as 10m, 2h, or an ISO timestamp. Used when traceId is absent.'
        },
        until: { type: 'string', description: 'End of the window as an ISO timestamp. Default now.' },
        limit: { type: 'integer', description: 'Events to return. Default 100.' }
      }
    }
  },
  {
    name: 'debug_search',
    title: 'Search spans',
    description:
      'Literal search across span payloads, names and errors. Returns the traces that matched.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text to look for.' },
        since: { type: 'string' },
        kind: { type: 'string', enum: ['rpc', 'sql', 'query'] },
        limit: { type: 'integer' }
      },
      required: ['query']
    }
  },
  {
    name: 'debug_errors',
    title: 'Failed traces',
    description: 'Traces with at least one failed span, newest first.',
    inputSchema: {
      type: 'object',
      properties: {
        since: { type: 'string', description: 'Default 24h.' },
        limit: { type: 'integer' }
      }
    }
  },
  {
    name: 'debug_doctor',
    title: 'Trace store status',
    description:
      'Where traces are read from, how many there are, and whether capture is running. Use when a tool returns nothing.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'cpu_profiles',
    title: 'List CPU profiles',
    description:
      'Main-thread CPU profiles recorded from the app window, newest first. A person records one in the debugger window: Ctrl+Shift+D, CPU tab, Start, use the app, Stop. Use this before cpu_profile.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: 'Rows to return. Default 20.' }
      }
    }
  },
  {
    name: 'cpu_profile',
    title: 'Read one CPU profile',
    description:
      'The category split, the functions with the most self time, and the heaviest stack for one recording. Self time is time with the function on top of the stack; total time includes what it called. Native is the browser itself (style, layout, paint), which is real main-thread cost.',
    inputSchema: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          description: 'Profile file from cpu_profiles. Default: the newest.'
        },
        limit: { type: 'integer', description: 'Functions to return. Default 25.' },
        fromMs: {
          type: 'number',
          description: 'Start of a window, in milliseconds from the start of the recording.'
        },
        toMs: {
          type: 'number',
          description: 'End of a window, in milliseconds from the start of the recording.'
        }
      }
    }
  },
  {
    name: 'cpu_hotspots',
    title: 'CPU hotspots',
    description:
      'Functions ranked by self time, optionally inside a time window and one category. Use this to answer "what was the main thread doing during that 400ms block". The window is in milliseconds from the start of the recording.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Profile file from cpu_profiles. Default: the newest.' },
        limit: { type: 'integer', description: 'Rows to return. Default 30.' },
        category: { type: 'string', enum: ['js', 'native', 'gc', 'other'] },
        fromMs: { type: 'number' },
        toMs: { type: 'number' }
      }
    }
  }
]

function callTool(name, args = {}) {
  const store = readStore()
  const spans = store.spans

  if (name === 'debug_traces') {
    const rows = indexTraces(
      filterSpans(spans, { since: args.since, channel: args.channel })
    ).filter((trace) => args.errorsOnly !== true || trace.status === 'error')
    if (rows.length === 0) {
      return empty(
        `No traces in ${dir}. Run a debug build (npm run dev), use the app, then try again.`
      )
    }
    const limit = Number(args.limit ?? 30)
    return {
      content: text(rows.slice(0, limit).map(formatTrace).join('\n')),
      structuredContent: { traces: rows.slice(0, limit), total: rows.length }
    }
  }

  if (name === 'debug_trace') {
    const spansForTrace = traceSpans(spans, args.traceId)
    if (spansForTrace.length === 0) {
      return empty(`No spans for trace ${args.traceId} in ${dir}.`)
    }
    const summary = indexTraces(spansForTrace)[0]
    const shapes = isShapesOnly(spansForTrace)
    const body = [
      formatTrace(summary),
      '',
      renderTree(spansForTrace, { payloads: true }),
      '',
      `statements: ${summary.statements}`
    ]
    if (shapes) {
      body.push(
        '',
        'payloads: shapes only. Values were redacted on the way to disk, so input, output and SQL literals are structure and types. The app window still shows full payloads.'
      )
    }
    return {
      content: text(body.join('\n')),
      structuredContent: {
        trace: summary,
        payloadMode: payloadModes(spansForTrace)[0] ?? null,
        spans: spansForTrace
      }
    }
  }

  if (name === 'debug_span') {
    const match = spans.find((span) => span.id === args.spanId)
    if (!match) return empty(`No span ${args.spanId} in ${dir}.`)
    return { content: text(match), structuredContent: match }
  }

  if (name === 'debug_sql') {
    const rows = statementsOf(spans, args.traceId)
    if (rows.length === 0) return empty(`No statements recorded for ${args.traceId}.`)
    return {
      content: text(
        rows.map((row) => `${formatMs(row.durationMs).padStart(8)}  ${row.sql}`).join('\n\n')
      ),
      structuredContent: { statements: rows }
    }
  }

  if (name === 'debug_cache') {
    const limit = Number(args.limit ?? 100)
    let window = null
    if (args.traceId) {
      const spansForTrace = traceSpans(spans, args.traceId)
      if (spansForTrace.length === 0) {
        return empty(`No spans for trace ${args.traceId} in ${dir}, so there is no window to place cache events in.`)
      }
      window = traceWindow(spansForTrace, args.traceId)
    } else {
      const from = args.since ? parseSince(args.since) : 0
      if (!from) {
        return empty(
          'Give a traceId, or a since window such as 10m. Cache events have no trace id of their own, so one of the two is needed.'
        )
      }
      const until = args.until ? Date.parse(args.until) : Date.now()
      window = {
        traceId: null,
        startedAt: from,
        endedAt: Number.isFinite(until) ? until : Date.now()
      }
    }

    const tail = window.traceId ? CACHE_TAIL_MS : 0
    const all = cacheDuring(window, store.cache, tail)
    const events = all.length > limit ? all.slice(0, limit) : all
    const when = window.traceId
      ? `from ${formatClock(window.startedAt)} to ${formatClock(window.endedAt)}` +
        (tail > 0 ? ` plus a ${tail}ms tail for the cache write that follows the call` : '')
      : `from ${new Date(window.startedAt).toISOString()} to ${new Date(
          window.endedAt
        ).toISOString()}`
    const header = [
      window.traceId ? `trace ${window.traceId}` : 'window',
      when,
      `${all.length} event${all.length === 1 ? '' : 's'} during this window`
    ].join('  ')
    const lines = [header, '']
    if (all.length === 0) {
      lines.push(
        'No cache events were recorded during this window. Cache events are written at most once per key per second, and only while the debug build is capturing.'
      )
    } else {
      lines.push(...events.map(formatCacheEvent))
      if (events.length < all.length) {
        lines.push('', `${all.length - events.length} later events not shown (limit ${limit}).`)
      }
    }
    const mode = payloadModes(
      window.traceId ? traceSpans(spans, window.traceId) : spans
    )[0] ?? null
    if (mode === 'shapes') {
      lines.push(
        '',
        'mode: shapes. Cache keys and payloads were redacted on write; action and status are intact.'
      )
    }
    lines.push(
      '',
      'association: during, not caused by. Cache events carry no trace id, so they are placed by time window against the trace start and end.'
    )
    return {
      content: text(lines.join('\n')),
      structuredContent: {
        association: 'during',
        window,
        tailMs: tail,
        mode,
        events,
        total: all.length
      }
    }
  }

  if (name === 'debug_search') {
    const matched = filterSpans(spans, { query: args.query, since: args.since, kind: args.kind })
    if (matched.length === 0) return empty(`No spans matched "${args.query}" in ${dir}.`)
    const traces = indexTraces(matched)
    const limit = Number(args.limit ?? 30)
    return {
      content: text(traces.slice(0, limit).map(formatTrace).join('\n')),
      structuredContent: { traces: traces.slice(0, limit), total: traces.length }
    }
  }

  if (name === 'debug_errors') {
    const rows = indexTraces(filterSpans(spans, { since: args.since ?? '24h' })).filter(
      (trace) => trace.status === 'error'
    )
    if (rows.length === 0) return empty(`No failed traces in ${args.since ?? '24h'} in ${dir}.`)
    const limit = Number(args.limit ?? 20)
    return {
      content: text(rows.slice(0, limit).map(formatTrace).join('\n')),
      structuredContent: { traces: rows.slice(0, limit), total: rows.length }
    }
  }

  if (name === 'debug_doctor') {
    const rows = indexTraces(spans)
    const modes = payloadModes(spans)
    const cpu = readCpuProfiles(dir)
    const report = {
      dir,
      exists: existsSync(dir),
      files: store.files.length,
      spans: spans.length,
      traces: rows.length,
      failed: rows.filter((trace) => trace.status === 'error').length,
      cacheEvents: store.cache.length,
      payloadModes: modes,
      newest: rows[0] ? formatTrace(rows[0]) : null,
      cpu: {
        dir: cpu.dir,
        files: cpu.profiles.length,
        skipped: cpu.skipped.length,
        newest: cpu.profiles[0] ? cpuProfileSummary(cpu.profiles[0]) : null
      },
      note: 'Trace files are written by debug builds only. A release build has no capture code, so an empty folder is expected outside `npm run dev`. A `shapes` file holds structure and types; values were redacted on write.',
      cpuNote:
        'CPU profiles are written to <logs>/cpu on each Stop in the debugger CPU tab. The newest 12 are kept. They contain function names and script URLs, not business data.'
    }
    return { content: text(report), structuredContent: report }
  }

  if (name === 'cpu_profiles') {
    const store = readCpuProfiles(dir)
    if (store.profiles.length === 0) {
      return empty(
        `No CPU profiles in ${store.dir}.\n` +
          'Open the debugger window (Ctrl+Shift+D), choose the CPU tab, press Start, use the app window, then press Stop. Each Stop writes one profile.'
      )
    }
    const selected = store.profiles.slice(0, Number(args.limit ?? 20))
    return {
      content: text(selected.map(formatCpuListItem).join('\n')),
      structuredContent: {
        dir: store.dir,
        profiles: selected.map(cpuProfileSummary),
        total: store.profiles.length,
        skipped: store.skipped
      }
    }
  }

  if (name === 'cpu_profile' || name === 'cpu_hotspots') {
    let target = null
    try {
      target = readCpuProfile(dir, args.file)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return empty(`${message}\nUse cpu_profiles to list what exists.`)
    }
    if (!target) {
      return empty(
        `No CPU profiles in ${resolveCpuDir(dir)}. Record one from the debugger's CPU tab first.`
      )
    }
    const analysis = analyzeCpuProfile(target.profile, {
      fromMs: args.fromMs,
      toMs: args.toMs
    })
    if (analysis.durationMs <= 0) {
      return empty(
        `That window has no samples. ${target.file} covers ${formatMs(
          target.durationMs
        )}; give fromMs/toMs inside it.`
      )
    }

    const limit = Number(args.limit ?? (name === 'cpu_profile' ? 25 : 30))
    if (name === 'cpu_hotspots') {
      const rows = args.category
        ? analysis.rows.filter((row) => row.category === args.category)
        : analysis.rows
      const selected = rows.slice(0, limit)
      const header = [
        `${target.file} · ${formatMs(analysis.durationMs)} · ${analysis.sampleCount.toLocaleString()} samples`,
        formatCpuCategories(analysis)
      ].join('\n')
      return {
        content: text([header, '', formatCpuRows(selected, analysis)].join('\n')),
        structuredContent: {
          file: target.file,
          capturedAt: target.capturedAt,
          ...analysis,
          rows: selected
        }
      }
    }

    return {
      content: text(formatCpuProfile(target, analysis, { limit })),
      structuredContent: {
        file: target.file,
        capturedAt: target.capturedAt,
        ...analysis,
        rows: analysis.rows.slice(0, limit)
      }
    }
  }

  throw new Error(`Unknown tool: ${name}`)
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

function replyError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } })
}

function handle(message) {
  const { id, method, params } = message
  if (method === undefined) return

  if (method === 'initialize') {
    reply(id, {
      protocolVersion: params?.protocolVersion ?? '2025-06-18',
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER_INFO,
      instructions:
        'Read-only access to Crown Books data-flow traces and CPU profiles. Start with debug_traces, then debug_trace for the call tree, then debug_sql or debug_span for detail. debug_cache places TanStack cache events by time window, so say "during", never "because of". For main-thread work that crossed no boundary, use cpu_profiles, then cpu_profile or cpu_hotspots; self time is the function\'s own cost, native is the browser (style, layout, paint).'
    })
    return
  }

  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return

  if (method === 'ping') {
    reply(id, {})
    return
  }

  if (method === 'tools/list') {
    reply(id, { tools: TOOLS })
    return
  }

  if (method === 'tools/call') {
    try {
      reply(id, callTool(params?.name, params?.arguments ?? {}))
    } catch (error) {
      replyError(id, -32603, error instanceof Error ? error.message : String(error))
    }
    return
  }

  if (id !== undefined) replyError(id, -32601, `Method not found: ${method}`)
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let newline = buffer.indexOf('\n')
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim()
    buffer = buffer.slice(newline + 1)
    if (line) {
      try {
        handle(JSON.parse(line))
      } catch (error) {
        process.stderr.write(`crown-debug: bad message: ${error.message}\n`)
      }
    }
    newline = buffer.indexOf('\n')
  }
})

process.stderr.write(`crown-debug: reading traces from ${dir}\n`)
process.stderr.write(`crown-debug: reading CPU profiles from ${resolveCpuDir(dir)}\n`)
