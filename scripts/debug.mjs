#!/usr/bin/env node
/**
 * Read the data-flow trace files from the terminal.
 *
 * Usage:
 *   npm run debug                        recent traces
 *   npm run debug -- trace <traceId>     one trace as a call tree, with payloads
 *   npm run debug -- span <spanId>       one span, raw
 *   npm run debug -- sql <traceId>       the statements a call ran
 *   npm run debug -- search "text"       literal search across spans
 *   npm run debug -- errors              failing traces
 *   npm run debug -- doctor              paths and counts
 *
 * Options:
 *   --dir <path>     trace directory (default: the app's user data logs)
 *   --dev            use the debug build's folder
 *   --release        use the installed build's folder
 *   --since <when>   10m, 2h, 7d, or an ISO timestamp
 *   --channel <name> one RPC channel, e.g. accounts:groups
 *   --kind <kind>    rpc | sql
 *   --limit <n>      rows to print (default 40)
 *   --json           print records as JSON
 *   --payloads       include input and output in the tree
 *   --no-color       disable ANSI colour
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
const command = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'traces'
const rest = command === argv[0] ? argv.slice(1) : argv

function parseArgs(args) {
  const options = { positional: [] }
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (!arg.startsWith('--')) {
      options.positional.push(arg)
      continue
    }
    const [rawKey, inline] = arg.slice(2).split('=', 2)
    const key = rawKey.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())
    if (inline !== undefined) {
      options[key] = inline
      continue
    }
    const next = args[index + 1]
    if (next && !next.startsWith('--')) {
      options[key] = next
      index += 1
    } else {
      options[key] = true
    }
  }
  return options
}

const options = parseArgs(rest)
const profile = options.dev === true ? 'dev' : options.release === true ? 'release' : 'auto'
const dir = resolveTraceDir({ dir: options.dir, profile })
const color = Boolean(process.stdout.isTTY) && options.noColor !== true

function fail(message) {
  console.error(message)
  process.exitCode = 1
}

function files() {
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter(isTraceFileName)
    .sort()
    .map((name) => join(dir, name))
}

function readSpans() {
  const spans = []
  for (const file of files()) spans.push(...parseTraceLines(readFileSync(file, 'utf8')))
  return spans
}

function noTraces() {
  fail(
    `No trace files in ${dir}\n` +
      'Run a debug build (npm run dev), use the app, then try again.\n' +
      'A release build writes no traces: the debugger is compiled out.'
  )
}

function paint(text, tone) {
  if (!color) return text
  const code = { red: 31, yellow: 33, green: 32, cyan: 36, dim: 90 }[tone]
  return code ? `\u001b[${code}m${text}\u001b[0m` : text
}

function traces() {
  const spans = filterSpans(readSpans(), { since: options.since, channel: options.channel })
  const rows = indexTraces(spans).filter(
    (trace) => options.errors !== true || trace.status === 'error'
  )
  if (rows.length === 0) {
    noTraces()
    return
  }
  const limit = Number(options.limit ?? 40)
  if (options.json) {
    console.log(JSON.stringify(rows.slice(0, limit), null, 2))
    return
  }
  for (const trace of rows.slice(0, limit)) {
    console.log(paint(formatTrace(trace), trace.status === 'error' ? 'red' : undefined))
    if (trace.error) {
      console.log(
        paint(`             ${trace.error.code ?? 'ERROR'} ${trace.error.message}`, 'red')
      )
    }
  }
  if (rows.length > limit)
    console.log(paint(`\n${rows.length - limit} older traces not shown.`, 'dim'))
}

function requireTraceId() {
  const traceId = options.positional[0]
  if (!traceId) {
    fail(`Give a trace id: npm run debug -- ${command} <traceId>`)
    return null
  }
  return traceId
}

function trace() {
  const traceId = requireTraceId()
  if (!traceId) return
  const spans = traceSpans(readSpans(), traceId)
  if (spans.length === 0) {
    fail(`No spans for trace ${traceId} in ${dir}.`)
    return
  }
  if (options.json) {
    console.log(JSON.stringify(spans, null, 2))
    return
  }
  const summary = indexTraces(spans)[0]
  console.log(paint(formatTrace(summary), summary.status === 'error' ? 'red' : 'cyan'))
  console.log('')
  console.log(renderTree(spans, { payloads: true }))
}

function span() {
  const spanId = options.positional[0]
  if (!spanId) {
    fail('Give a span id: npm run debug -- span <spanId>')
    return
  }
  const match = readSpans().find((entry) => entry.id === spanId)
  if (!match) {
    fail(`No span ${spanId} in ${dir}.`)
    return
  }
  console.log(JSON.stringify(match, null, 2))
}

function sql() {
  const traceId = requireTraceId()
  if (!traceId) return
  const rows = statementsOf(readSpans(), traceId)
  if (rows.length === 0) {
    console.log(`No statements recorded for ${traceId}.`)
    return
  }
  for (const row of rows) {
    console.log(paint(`${formatMs(row.durationMs).padStart(8)}  ${row.id}`, 'dim'))
    console.log(`${row.sql}\n`)
  }
}

function search() {
  const query = options.query ?? options.positional.join(' ')
  if (!query) {
    fail('Give a search text: npm run debug -- search "text"')
    return
  }
  const spans = filterSpans(readSpans(), {
    query,
    since: options.since,
    channel: options.channel,
    kind: options.kind
  })
  if (spans.length === 0) {
    console.log(`No spans matched "${query}" in ${dir}.`)
    return
  }
  const limit = Number(options.limit ?? 40)
  const tracesById = new Map(indexTraces(spans).map((trace) => [trace.traceId, trace]))
  for (const trace of [...tracesById.values()].slice(0, limit)) {
    console.log(paint(formatTrace(trace), trace.status === 'error' ? 'red' : undefined))
  }
  if (tracesById.size > limit) {
    console.log(paint(`\n${tracesById.size - limit} more traces matched.`, 'dim'))
  }
}

function errors() {
  options.errors = true
  options.since = options.since ?? '24h'
  traces()
}

function doctor() {
  const list = files()
  const spans = readSpans()
  const rows = indexTraces(spans)
  console.log(`profile       : ${profile}`)
  console.log(`trace dir     : ${dir}`)
  console.log(`dev traces    : ${resolveTraceDir({ profile: 'dev' })}`)
  console.log(`release traces: ${resolveTraceDir({ profile: 'release' })}`)
  console.log(`exists        : ${existsSync(dir) ? 'yes' : 'no'}`)
  console.log(`files         : ${list.length}`)
  console.log(`spans         : ${spans.length}`)
  console.log(`traces        : ${rows.length}`)
  console.log(`failed        : ${rows.filter((trace) => trace.status === 'error').length}`)
  console.log(`statements    : ${spans.filter((span) => span.kind === 'sql').length}`)
  const newest = rows[0]
  if (newest) {
    console.log(`newest        : ${formatTrace(newest)}`)
  }
  console.log('')
  console.log('Trace files are written by debug builds only. A release build has no')
  console.log('capture code, so an empty folder is expected outside `npm run dev`.')
}

switch (command) {
  case 'traces':
    traces()
    break
  case 'trace':
    trace()
    break
  case 'span':
    span()
    break
  case 'sql':
    sql()
    break
  case 'search':
    search()
    break
  case 'errors':
    errors()
    break
  case 'doctor':
    doctor()
    break
  case 'path':
    console.log(dir)
    break
  case 'help':
  case '--help':
  case '-h':
    console.log(
      readFileSync(new URL(import.meta.url), 'utf8')
        .split('*/')[0]
        .replace(/^\/\*\*?/, '')
    )
    break
  default:
    fail(`Unknown command: ${command}\nTry: traces, trace, span, sql, search, errors, doctor, path`)
}
