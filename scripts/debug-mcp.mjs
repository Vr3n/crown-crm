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

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  filterSpans,
  formatMs,
  formatTrace,
  indexTraces,
  isTraceFileName,
  parseTraceLines,
  renderTree,
  resolveTraceDir,
  statementsOf,
  traceSpans
} from './lib/debug-core.mjs'

const argv = process.argv.slice(2)
const dirFlag = argv.indexOf('--dir')
const profile = argv.includes('--release') ? 'release' : argv.includes('--dev') ? 'dev' : 'auto'
const dir = resolveTraceDir({
  dir: dirFlag >= 0 ? argv[dirFlag + 1] : undefined,
  profile
})

const SERVER_INFO = { name: 'crown-debug', version: '1.0.0' }

function readSpans() {
  if (!existsSync(dir)) return []
  const spans = []
  for (const name of readdirSync(dir).filter(isTraceFileName).sort()) {
    spans.push(...parseTraceLines(readFileSync(join(dir, name), 'utf8')))
  }
  return spans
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
    name: 'debug_search',
    title: 'Search spans',
    description:
      'Literal search across span payloads, names and errors. Returns the traces that matched.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text to look for.' },
        since: { type: 'string' },
        kind: { type: 'string', enum: ['rpc', 'sql'] },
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
  }
]

function callTool(name, args = {}) {
  const spans = readSpans()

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
    const body = [
      formatTrace(summary),
      '',
      renderTree(spansForTrace, { payloads: true }),
      '',
      `statements: ${summary.statements}`
    ].join('\n')
    return { content: text(body), structuredContent: { trace: summary, spans: spansForTrace } }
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
    const report = {
      dir,
      exists: existsSync(dir),
      files: existsSync(dir) ? readdirSync(dir).filter(isTraceFileName).length : 0,
      spans: spans.length,
      traces: rows.length,
      failed: rows.filter((trace) => trace.status === 'error').length,
      newest: rows[0] ? formatTrace(rows[0]) : null,
      note: 'Trace files are written by debug builds only. A release build has no capture code, so an empty folder is expected outside `npm run dev`.'
    }
    return { content: text(report), structuredContent: report }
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
        'Read-only access to Crown Books data-flow traces. Start with debug_traces, then debug_trace for the call tree, then debug_sql or debug_span for detail.'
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
