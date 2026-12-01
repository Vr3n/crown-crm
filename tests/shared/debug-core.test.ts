import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  CACHE_TAIL_MS,
  buildTraceTree,
  cacheDuring,
  filterSpans,
  flattenTrace,
  formatCacheEvent,
  indexTraces,
  isShapesOnly,
  isTraceFileName,
  parseTraceLines,
  parseTraceText,
  payloadModes,
  readTraceStore,
  renderTree,
  resolveTraceDir,
  statementsOf,
  traceSpans,
  traceWindow
} from '../../scripts/lib/debug-core.mjs'

/**
 * The trace file is written by `src-tauri/src/debug/live.rs`. These fixtures use
 * the same field names, so a rename on the Rust side breaks this test rather
 * than silently emptying the CLI.
 */
const SPANS = [
  {
    id: 'r1',
    traceId: 'trace-a',
    parentId: null,
    side: 'renderer',
    kind: 'rpc',
    name: 'accounts:groups',
    startedAt: 1_000,
    durationMs: 12.4,
    status: 'ok',
    input: { args: [{ includeInactive: false }] },
    output: [{ id: 1, name: 'Assets' }]
  },
  {
    id: 's1',
    traceId: 'trace-a',
    parentId: 'r1',
    side: 'backend',
    kind: 'rpc',
    name: 'accounts:groups',
    startedAt: 1_002,
    durationMs: 11.1,
    status: 'ok',
    input: { args: [] },
    output: [{ id: 1, name: 'Assets' }]
  },
  {
    id: 's2',
    traceId: 'trace-a',
    parentId: 's1',
    side: 'backend',
    kind: 'sql',
    name: 'SELECT id, name FROM account_groups WHERE company_id = 1',
    startedAt: 1_003,
    durationMs: 0.4,
    status: 'ok',
    input: { sql: 'SELECT id, name FROM account_groups WHERE company_id = 1' },
    output: null
  },
  {
    id: 'r2',
    traceId: 'trace-b',
    parentId: null,
    side: 'renderer',
    kind: 'rpc',
    name: 'vouchers:post',
    startedAt: 2_000,
    durationMs: 40,
    status: 'error',
    input: { args: [] },
    error: { code: 'VOUCHER_UNBALANCED', message: 'Debits do not equal credits' }
  }
]

const LINES = [...SPANS.map((span) => JSON.stringify(span)), 'not json', ''].join('\n')

describe('debug CLI core', () => {
  it('parses trace JSONL and skips a half-written line', () => {
    const spans = parseTraceLines(LINES)
    expect(spans).toHaveLength(4)
    expect(spans[0].traceId).toBe('trace-a')
  })

  it('recognises only trace files', () => {
    expect(isTraceFileName('debug-2026-12-01.jsonl')).toBe(true)
    expect(isTraceFileName('app-2026-12-01.jsonl')).toBe(false)
  })

  it('summarises one trace per trace id, newest first', () => {
    const traces = indexTraces(parseTraceLines(LINES))
    expect(traces).toHaveLength(2)
    expect(traces[0].traceId).toBe('trace-b')
    expect(traces[0].status).toBe('error')
    expect(traces[1].statements).toBe(1)
    expect(traces[1].spans).toBe(3)
    expect(traces[1].durationMs).toBeCloseTo(13.1)
  })

  it('nests the backend command and its statement under the renderer call', () => {
    const tree = buildTraceTree(traceSpans(parseTraceLines(LINES), 'trace-a'))
    expect(tree).toHaveLength(1)
    expect(tree[0].id).toBe('r1')
    expect(tree[0].children[0].id).toBe('s1')
    expect(tree[0].children[0].children[0].id).toBe('s2')
    expect(flattenTrace(tree).map((node) => node.depth)).toEqual([0, 1, 2])
  })

  it('keeps a span whose parent is missing instead of dropping it', () => {
    const orphan = { ...SPANS[2], id: 's9', parentId: 'gone' }
    const tree = buildTraceTree([orphan])
    expect(tree.map((node) => node.id)).toEqual(['s9'])
  })

  it('lists the statements of a trace in order', () => {
    const rows = statementsOf(parseTraceLines(LINES), 'trace-a')
    expect(rows).toHaveLength(1)
    expect(rows[0].sql).toContain('FROM account_groups')
  })

  it('filters spans by text, kind and window', () => {
    const spans = parseTraceLines(LINES)
    expect(filterSpans(spans, { query: 'VOUCHER_UNBALANCED' })).toHaveLength(1)
    expect(filterSpans(spans, { kind: 'sql' })).toHaveLength(1)
    expect(filterSpans(spans, { since: '1970-01-01T00:00:01Z' })).toHaveLength(4)
    expect(filterSpans(spans, { since: '1970-01-01T00:00:01.500Z' })).toHaveLength(1)
  })

  it('renders the tree with payloads for the CLI', () => {
    const body = renderTree(traceSpans(parseTraceLines(LINES), 'trace-a'), { payloads: true })
    expect(body).toContain('ui rpc')
    expect(body).toContain('rust sql')
    expect(body).toContain('output')
  })

  it('names a trace after the RPC channel when a query span opened it', () => {
    const query = {
      id: 'w1',
      traceId: 'trace-a',
      parentId: null,
      side: 'renderer',
      kind: 'query',
      name: '["accounts","groups"]',
      startedAt: 990,
      durationMs: 20,
      status: 'ok'
    }
    const call = { ...SPANS[0], parentId: 'w1' }
    const spans = [query, call, SPANS[1], SPANS[2]]
    const [trace] = indexTraces(spans)
    expect(trace.name).toBe('accounts:groups')

    const tree = buildTraceTree(traceSpans(spans, 'trace-a'))
    expect(tree[0].id).toBe('w1')
    expect(tree[0].children[0].id).toBe('r1')
  })

  it('reads traces beside the logs unless a directory is given', () => {
    expect(resolveTraceDir({ dir: 'C:/tmp/traces' })).toMatch(/tmp[\\/]traces$/)
    expect(resolveTraceDir({ env: { CROWN_BOOKS_USER_DATA: 'C:/data' }, profile: 'dev' })).toMatch(
      /data[\\/]logs$/
    )
  })
})

/**
 * The header, the cache lines and the `$` markers are the newer half of the
 * file contract. `src-tauri/src/debug/live.rs` writes them; these fixtures hold
 * that writer to its shape.
 */
const HEADER = JSON.stringify({ type: 'header', format: 1, mode: 'shapes', at: 900 })
const SHAPES_SPAN = JSON.stringify({
  id: 's1',
  traceId: 'trace-shaped',
  parentId: null,
  side: 'backend',
  kind: 'rpc',
  name: 'parties:list',
  startedAt: 1_000,
  durationMs: 5,
  status: 'ok',
  input: { args: [{ $num: true }] },
  output: { $arr: 1, $items: [{ name: { $str: 12 } }] }
})
const CACHE_LINES = [
  {
    type: 'cache',
    id: 'c1',
    at: 1_001,
    kind: 'query',
    action: 'invalidate',
    key: '["parties"]',
    status: 'success'
  },
  {
    type: 'cache',
    id: 'c2',
    at: 1_003,
    kind: 'query',
    action: 'success',
    key: '["parties"]',
    status: 'success'
  },
  {
    type: 'cache',
    id: 'c3',
    at: 2_500,
    kind: 'mutation',
    action: 'success',
    key: '["voucher"]',
    status: 'success'
  }
]
const SHAPES_FILE = [HEADER, SHAPES_SPAN, ...CACHE_LINES.map((line) => JSON.stringify(line))]
  .join('\n')
  .concat('\n')

describe('debug trace file contract', () => {
  it('reads the header without counting it as a span', () => {
    const parsed = parseTraceText(SHAPES_FILE)
    expect(parsed.header.mode).toBe('shapes')
    expect(parsed.spans).toHaveLength(1)
    expect(parsed.spans[0].traceId).toBe('trace-shaped')
  })

  it('marks every line under a header with that run mode', () => {
    const parsed = parseTraceText(SHAPES_FILE)
    expect(parsed.spans[0].traceMode).toBe('shapes')
    expect(parsed.cache.every((event) => event.traceMode === 'shapes')).toBe(true)
    expect(payloadModes(parsed.spans)).toEqual(['shapes'])
    expect(isShapesOnly(parsed.spans)).toBe(true)
  })

  it('leaves an older file without a header unmarked', () => {
    const parsed = parseTraceText(JSON.stringify(SPANS[0]))
    expect(parsed.header).toBeNull()
    expect(parsed.spans[0].traceMode).toBeUndefined()
    expect(isShapesOnly(parsed.spans)).toBe(false)
  })

  it('keeps cache lines out of the spans and statements', () => {
    const parsed = parseTraceText(SHAPES_FILE)
    expect(parsed.cache.map((event) => event.id)).toEqual(['c1', 'c2', 'c3'])
    expect(indexTraces(parsed.spans)).toHaveLength(1)
    expect(statementsOf(parsed.spans, 'trace-shaped')).toHaveLength(0)
  })

  it('places cache events inside the trace window by time, not by causality', () => {
    const parsed = parseTraceText(SHAPES_FILE)
    const window = traceWindow(parsed.spans, 'trace-shaped')
    expect(window).toMatchObject({ traceId: 'trace-shaped', startedAt: 1_000, endedAt: 1_005 })
    const during = cacheDuring(window, parsed.cache)
    expect(during.map((event) => event.id)).toEqual(['c1', 'c2'])
    expect(cacheDuring(window, parsed.cache).some((event) => event.id === 'c3')).toBe(false)
  })

  it('returns nothing for a trace that does not exist', () => {
    expect(traceWindow(parseTraceLines(SHAPES_FILE), 'missing')).toBeNull()
    expect(cacheDuring(null, parseTraceText(SHAPES_FILE).cache)).toEqual([])
  })

  it('looks a little past the end for the cache write that follows the call', () => {
    const parsed = parseTraceText(SHAPES_FILE)
    const window = traceWindow(parsed.spans, 'trace-shaped')
    const late = {
      type: 'cache',
      id: 'c4',
      at: window.endedAt + 20,
      kind: 'query',
      action: 'success',
      key: '["parties"]',
      status: 'success'
    }
    expect(cacheDuring(window, [late])).toEqual([])
    expect(cacheDuring(window, [late], CACHE_TAIL_MS).map((event) => event.id)).toEqual(['c4'])
  })

  it('formats a cache line for the terminal', () => {
    const [event] = parseTraceText(SHAPES_FILE).cache
    const line = formatCacheEvent(event)
    expect(line).toContain('query')
    expect(line).toContain('invalidate')
    expect(line).toContain('["parties"]')
  })

  it('does not let the mode marker match a payload search', () => {
    const parsed = parseTraceText(SHAPES_FILE)
    expect(filterSpans(parsed.spans, { query: 'shapes' })).toHaveLength(0)
    expect(filterSpans(parsed.spans, { query: 'parties:list' })).toHaveLength(1)
  })
})

describe('debug trace store', () => {
  const dir = mkdtempSync(join(tmpdir(), 'crown-books-traces-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  writeFileSync(join(dir, 'debug-2026-12-01.jsonl'), SHAPES_FILE)
  writeFileSync(join(dir, 'debug-2026-11-30.jsonl'), JSON.stringify(SPANS[0]))
  writeFileSync(join(dir, 'app-2026-12-01.jsonl'), 'not a trace')

  it('reads only trace files and merges their spans, cache lines and headers', () => {
    const store = readTraceStore(dir)
    expect(store.files).toHaveLength(2)
    expect(store.spans).toHaveLength(2)
    expect(store.cache).toHaveLength(3)
    expect(store.headers).toHaveLength(1)
    expect(store.headers[0].mode).toBe('shapes')
  })

  it('treats a missing directory as empty', () => {
    const store = readTraceStore(join(dir, 'gone'))
    expect(store.files).toEqual([])
    expect(store.spans).toEqual([])
    expect(store.cache).toEqual([])
  })
})
