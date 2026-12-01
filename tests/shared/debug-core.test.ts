import { describe, expect, it } from 'vitest'
import {
  buildTraceTree,
  filterSpans,
  flattenTrace,
  indexTraces,
  isTraceFileName,
  parseTraceLines,
  renderTree,
  resolveTraceDir,
  statementsOf,
  traceSpans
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

  it('reads traces beside the logs unless a directory is given', () => {
    expect(resolveTraceDir({ dir: 'C:/tmp/traces' })).toMatch(/tmp[\\/]traces$/)
    expect(resolveTraceDir({ env: { CROWN_BOOKS_USER_DATA: 'C:/data' }, profile: 'dev' })).toMatch(
      /data[\\/]logs$/
    )
  })
})
