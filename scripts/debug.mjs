#!/usr/bin/env node
/**
 * Read the data-flow trace files from the terminal.
 *
 * Usage:
 *   npm run debug                        recent traces
 *   npm run debug -- trace <traceId>     one trace as a call tree, with payloads
 *   npm run debug -- span <spanId>       one span, raw
 *   npm run debug -- sql <traceId>       the statements a call ran
 *   npm run debug -- cache <traceId>     cache events during that trace
 *   npm run debug -- search "text"       literal search across spans
 *   npm run debug -- errors              failing traces
 *   npm run debug -- doctor              paths and counts
 *   npm run debug -- cpu                 recent CPU profiles
 *   npm run debug -- cpu <file>          one profile: categories, hotspots, stack
 *
 * Options:
 *   --dir <path>     trace directory (default: the app's user data logs)
 *   --dev            use the debug build's folder
 *   --release        use the installed build's folder
 *   --since <when>   10m, 2h, 7d, or an ISO timestamp
 *   --channel <name> one RPC channel, e.g. accounts:groups
 *   --kind <kind>    rpc | sql | query
 *   --limit <n>      rows to print (default 40)
 *   --json           print records as JSON
 *   --payloads       include input and output in the tree
 *   --from-ms <n>    CPU window start, in ms from the recording start
 *   --to-ms <n>      CPU window end, in ms from the recording start
 *   --no-color       disable ANSI colour
 */

import { existsSync, readFileSync } from 'node:fs'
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
import {
  analyzeCpuProfile,
  formatCpuListItem,
  formatCpuProfile,
  readCpuProfile,
  readCpuProfiles
} from './lib/cpu-core.mjs'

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

function readStore() {
  return readTraceStore(dir)
}

function readSpans() {
  return readStore().spans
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
  if (isShapesOnly(spans)) {
    console.log(
      paint(
        'payloads: shapes only. Values were redacted on the way to disk, so input, output and\n' +
          'SQL literals are structure and types. The app window still shows them. Set\n' +
          'CROWN_BOOKS_DEBUG_TRACE=full and restart the app to record values.',
        'yellow'
      )
    )
  }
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

function cache() {
  const traceId = requireTraceId()
  if (!traceId) return
  const data = readStore()
  const spans = traceSpans(data.spans, traceId)
  if (spans.length === 0) {
    fail(`No spans for trace ${traceId} in ${dir}.`)
    return
  }
  const window = traceWindow(spans, traceId)
  const events = cacheDuring(window, data.cache, CACHE_TAIL_MS)
  if (options.json) {
    console.log(
      JSON.stringify(
        {
          traceId,
          association: 'during',
          window,
          tailMs: CACHE_TAIL_MS,
          mode: payloadModes(spans)[0] ?? null,
          events
        },
        null,
        2
      )
    )
    return
  }

  const summary = indexTraces(spans)[0]
  console.log(paint(formatTrace(summary), summary.status === 'error' ? 'red' : 'cyan'))
  console.log(
    paint(
      `window ${formatClock(window.startedAt)} → ${formatClock(
        window.endedAt
      )} (${formatMs(window.durationMs)}), plus a ${CACHE_TAIL_MS}ms tail for the cache write that follows the call`,
      'dim'
    )
  )
  if (payloadModes(spans)[0] === 'shapes') {
    console.log(paint('this file is shapes only, so cache keys are redacted on write', 'dim'))
  }
  if (events.length === 0) {
    console.log('No cache events were written during this trace.')
    console.log(
      paint(
        'Cache events are placed by time, so an empty answer means none were recorded in the\n' +
          'window; it does not mean the trace touched no data.',
        'dim'
      )
    )
    return
  }
  console.log(
    `${events.length} cache event${events.length === 1 ? '' : 's'} during this trace. ` +
      'Association is by time window, not causality.'
  )
  for (const event of events) console.log(formatCacheEvent(event))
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

function cpu() {
  const store = readCpuProfiles(dir)
  if (store.profiles.length === 0) {
    fail(
      `No CPU profiles in ${store.dir}\n` +
        'Open the debugger window (Ctrl+Shift+D), choose CPU, press Start, use the app,\n' +
        'then press Stop. Each Stop writes one profile.'
    )
    return
  }

  const file = options.positional[0]
  if (!file) {
    const limit = Number(options.limit ?? 20)
    for (const profile of store.profiles.slice(0, limit)) {
      console.log(formatCpuListItem(profile))
    }
    if (store.profiles.length > limit) {
      console.log(paint(`\n${store.profiles.length - limit} older profiles not shown.`, 'dim'))
    }
    return
  }

  let target = null
  try {
    target = readCpuProfile(dir, file)
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
    return
  }
  if (!target) {
    fail(`No CPU profile ${file} in ${store.dir}.`)
    return
  }

  const analysis = analyzeCpuProfile(target.profile, {
    fromMs: options.fromMs === undefined ? undefined : Number(options.fromMs),
    toMs: options.toMs === undefined ? undefined : Number(options.toMs)
  })
  if (options.json) {
    console.log(
      JSON.stringify(
        {
          file: target.file,
          capturedAt: target.capturedAt,
          durationMs: target.durationMs,
          samplingIntervalUs: target.samplingIntervalUs,
          ...analysis
        },
        null,
        2
      )
    )
    return
  }
  console.log(formatCpuProfile(target, analysis, { limit: Number(options.limit ?? 25) }))
}

function doctor() {
  const data = readStore()
  const spans = data.spans
  const rows = indexTraces(spans)
  const modes = payloadModes(spans)
  console.log(`profile       : ${profile}`)
  console.log(`trace dir     : ${dir}`)
  console.log(`dev traces    : ${resolveTraceDir({ profile: 'dev' })}`)
  console.log(`release traces: ${resolveTraceDir({ profile: 'release' })}`)
  console.log(`exists        : ${existsSync(dir) ? 'yes' : 'no'}`)
  console.log(`files         : ${data.files.length}`)
  console.log(`spans         : ${spans.length}`)
  console.log(`traces        : ${rows.length}`)
  console.log(`failed        : ${rows.filter((trace) => trace.status === 'error').length}`)
  console.log(`statements    : ${spans.filter((span) => span.kind === 'sql').length}`)
  console.log(`cache events  : ${data.cache.length}`)
  console.log(
    `payloads      : ${modes.length > 0 ? modes.join(', ') : 'unknown (no header in these files)'}`
  )
  const cpuProfiles = readCpuProfiles(dir)
  console.log(`cpu profiles  : ${cpuProfiles.profiles.length} in ${cpuProfiles.dir}`)
  if (cpuProfiles.profiles[0]) {
    console.log(`newest cpu    : ${formatCpuListItem(cpuProfiles.profiles[0])}`)
  }
  const newest = rows[0]
  if (newest) {
    console.log(`newest        : ${formatTrace(newest)}`)
  }
  console.log('')
  console.log('Trace files are written by debug builds only. A release build has no')
  console.log('capture code, so an empty folder is expected outside `npm run dev`.')
  console.log('A `shapes` file holds structure and types; values were redacted on write.')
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
  case 'cache':
    cache()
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
  case 'cpu':
    cpu()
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
    fail(
      `Unknown command: ${command}\nTry: traces, trace, span, sql, cache, search, errors, cpu, doctor, path`
    )
}
