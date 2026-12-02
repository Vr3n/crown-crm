import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, within, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MutationObserver, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { invoke } from '@tauri-apps/api/core'
import DebugPage from '@/debug/DebugPage'
import { addCacheEvent, addSpan, clearDebug, setPaused } from '@/debug/store'
import {
  buildTree,
  diffSpans,
  formatMsDelta,
  formatPercentDelta,
  groupTraces,
  routeLabel,
  summarizeTraces,
  type SpanRecord
} from '@/debug/model'
import { highlightJson, highlightSql } from '@/debug/highlight'
import { flattenPayload, cellText, diffPayload } from '@/debug/payload'
import { lintSql } from '@/debug/sql-lint'
import { heatColor } from '@/debug/palette'
import { beginCall, endCall } from '@/debug/hooks'
import { installDebugCapture } from '@/debug/capture'
import { TracedMutationCache, TracedQueryClient } from '@/debug/traces'

// The capture flushes spans through the Tauri bridge. Nothing else in this file
// reaches for it, so a single stub serves both the page and the capture test.
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(() => Promise.resolve(undefined)) }))

/**
 * Behaviour at the three boundaries the debugger has: the pure model that turns
 * spans into traces and groups, the tokenizers that colour payloads, and the
 * rendered page a person navigates.
 */

function span(overrides: Partial<SpanRecord>): SpanRecord {
  return {
    id: 'r1',
    traceId: 'trace-a',
    parentId: null,
    side: 'renderer',
    kind: 'rpc',
    name: 'accounts:groups',
    startedAt: 1_000,
    durationMs: 12,
    status: 'ok',
    input: { args: [{ includeInactive: false }] },
    output: [{ id: 1, name: 'Assets' }],
    error: null,
    stack: ['call (api/index.ts:87:19)', 'queryFn (accounts/queries.ts:12:24)'],
    route: '/masters/accounts',
    ...overrides
  }
}

const CALL = span({})
const COMMAND = span({
  id: 's1',
  parentId: 'r1',
  side: 'backend',
  name: 'accounts:groups',
  startedAt: 1_002,
  durationMs: 10,
  input: { args: [] }
})
const STATEMENT = span({
  id: 's2',
  parentId: 's1',
  side: 'backend',
  kind: 'sql',
  name: 'SELECT id, name FROM account_groups WHERE company_id = 1',
  startedAt: 1_003,
  durationMs: 0.4,
  input: { sql: 'SELECT id, name FROM account_groups WHERE company_id = 1' },
  output: null,
  stack: undefined
})

function renderPage(): void {
  render(<DebugPage />)
}

describe('debugger model', () => {
  it('summarises a trace from its spans and names it after the renderer call', () => {
    const [trace] = summarizeTraces([CALL, COMMAND, STATEMENT])
    expect(trace.name).toBe('accounts:groups')
    expect(trace.spans).toBe(3)
    expect(trace.statements).toBe(1)
    expect(trace.status).toBe('ok')
    expect(trace.route).toBe('/masters/accounts')
  })

  it('marks a trace failed when any span failed, and keeps the code', () => {
    const failed = span({
      id: 'r2',
      traceId: 'trace-b',
      status: 'error',
      error: { code: 'CONFLICT', message: 'Already posted' }
    })
    const [trace] = summarizeTraces([failed])
    expect(trace.status).toBe('error')
    expect(trace.error?.code).toBe('CONFLICT')
  })

  it('nests the command under the call and the statement under the command', () => {
    const [root] = buildTree([CALL, COMMAND, STATEMENT])
    expect(root.id).toBe('r1')
    expect(root.children[0].id).toBe('s1')
    expect(root.children[0].children[0].id).toBe('s2')
    expect(root.children[0].children[0].depth).toBe(2)
  })

  it('puts the query above the call, so a trace reads in four levels', () => {
    const query = span({ id: 'w1', kind: 'query', name: '["accounts","groups"]', startedAt: 999 })
    const call = { ...CALL, parentId: 'w1' }
    // Deliberately out of capture order: the tree sorts by start, not arrival.
    const [root] = buildTree([STATEMENT, COMMAND, call, query])
    expect(root.id).toBe('w1')
    expect(root.children[0].id).toBe('r1')
    expect(root.children[0].children[0].id).toBe('s1')
    expect(root.children[0].children[0].children[0].id).toBe('s2')
    expect(root.children[0].children[0].children[0].depth).toBe(3)
  })

  it('still names the trace after the channel when a query span leads it', () => {
    const query = span({ id: 'w1', kind: 'query', name: '["accounts","groups"]', startedAt: 999 })
    const [trace] = summarizeTraces([query, CALL, COMMAND, STATEMENT])
    expect(trace.name).toBe('accounts:groups')
    expect(trace.spans).toBe(4)
  })

  it('promotes a call whose parent is not in the capture to a root', () => {
    const orphan = span({ id: 'r9', parentId: 'w-gone', traceId: 'trace-orphan' })
    const roots = buildTree([orphan])
    expect(roots.map((root) => root.id)).toEqual(['r9'])
    expect(roots[0].depth).toBe(0)
  })

  it('groups calls fired on the same screen into one burst', () => {
    const traces = summarizeTraces([
      CALL,
      COMMAND,
      STATEMENT,
      span({ id: 'r2', traceId: 'trace-b', name: 'accounts:list', startedAt: 1_200 }),
      span({ id: 'r3', traceId: 'trace-c', name: 'units:list', startedAt: 1_400 })
    ])
    const groups = groupTraces(traces)
    expect(groups).toHaveLength(1)
    expect(groups[0].label).toBe('Masters · Accounts')
    expect(groups[0].traces).toHaveLength(3)
    expect(groups[0].statements).toBe(1)
  })

  it('starts a new group when the screen changes or the app goes quiet', () => {
    const traces = summarizeTraces([
      CALL,
      span({
        id: 'r2',
        traceId: 'trace-b',
        name: 'dashboard:summary',
        startedAt: 2_000,
        route: '/'
      }),
      span({ id: 'r3', traceId: 'trace-c', name: 'accounts:list', startedAt: 9_000 })
    ])
    const groups = groupTraces(traces, 1_200)
    expect(groups.map((group) => group.label)).toEqual([
      'Masters · Accounts',
      'Home',
      'Masters · Accounts'
    ])
    expect(groups.map((group) => group.colorIndex)).toEqual([0, 1, 2])
  })

  it('labels routes for people', () => {
    expect(routeLabel('/')).toBe('Home')
    expect(routeLabel('/dashboard')).toBe('Dashboard')
    expect(routeLabel('/masters/accounts')).toBe('Masters · Accounts')
    expect(routeLabel('/parties/12')).toBe('Parties · #12')
  })
})

describe('trace diff', () => {
  const SQL = 'SELECT id, name FROM account_groups WHERE company_id = 1'

  function trace(
    traceId: string,
    prefix: string,
    startedAt: number,
    callMs: number
  ): SpanRecord[] {
    return [
      span({
        id: `${prefix}-q`,
        traceId,
        parentId: null,
        kind: 'query',
        name: '["accounts","groups"]',
        startedAt,
        durationMs: callMs + 2,
        input: { queryKey: ['accounts', 'groups'] },
        output: null
      }),
      span({
        id: `${prefix}-r`,
        traceId,
        parentId: `${prefix}-q`,
        startedAt: startedAt + 1,
        durationMs: callMs
      }),
      span({
        id: `${prefix}-c`,
        traceId,
        parentId: `${prefix}-r`,
        side: 'backend',
        startedAt: startedAt + 2,
        durationMs: callMs - 1
      }),
      span({
        id: `${prefix}-s`,
        traceId,
        parentId: `${prefix}-c`,
        side: 'backend',
        kind: 'sql',
        name: SQL,
        startedAt: startedAt + 3,
        durationMs: 0.4,
        input: { sql: SQL }
      })
    ]
  }

  it('lines up every span that appears in both captures, by name and depth', () => {
    const rows = diffSpans(trace('trace-old', 'old', 1_000, 12), trace('trace-new', 'new', 5_000, 20))
    expect(rows.map((row) => row.name)).toEqual([
      '["accounts","groups"]',
      'accounts:groups',
      'accounts:groups',
      SQL
    ])
    expect(rows.map((row) => row.depth)).toEqual([0, 1, 2, 3])
    expect(rows.every((row) => row.presence === 'both')).toBe(true)
  })

  it('states the delta in milliseconds and in percent', () => {
    const rows = diffSpans(trace('trace-old', 'old', 1_000, 12), trace('trace-new', 'new', 5_000, 20))
    const call = rows[1]
    expect(call.deltaMs).toBe(8)
    expect(call.deltaPercent).toBeCloseTo(66.67, 1)
    expect(formatMsDelta(call.deltaMs!)).toBe('+8.00 ms')
    expect(formatPercentDelta(call.deltaPercent)).toBe('+66.7%')
    expect(formatMsDelta(rows[3].deltaMs!)).toBe('no change')
  })

  it('labels a span only one capture has instead of calling it a change', () => {
    const pinned = trace('trace-old', 'old', 1_000, 12)
    const current = trace('trace-new', 'new', 5_000, 20)
    current.push(
      span({
        id: 'new-extra',
        traceId: 'trace-new',
        parentId: 'new-c',
        side: 'backend',
        kind: 'sql',
        name: 'SELECT * FROM parties',
        startedAt: 5_004,
        durationMs: 0.2,
        input: { sql: 'SELECT * FROM parties' }
      })
    )

    const rows = diffSpans(pinned, current)
    const added = rows.filter((row) => row.presence === 'added')
    expect(added).toHaveLength(1)
    expect(added[0].name).toBe('SELECT * FROM parties')
    expect(added[0].pinned).toBeNull()
    expect(added[0].deltaMs).toBeNull()
    expect(added[0].deltaPercent).toBeNull()

    const removed = diffSpans(current, pinned).filter((row) => row.presence === 'removed')
    expect(removed.map((row) => row.name)).toEqual(['SELECT * FROM parties'])
  })

  it('keeps two identical statements at the same depth on separate rows', () => {
    const statement = (id: string, traceId: string, parentId: string, durationMs: number): SpanRecord =>
      span({
        id,
        traceId,
        parentId,
        side: 'backend',
        kind: 'sql',
        name: 'SELECT 1',
        startedAt: 1_010,
        durationMs
      })
    const pinned = [CALL, statement('a1', 'trace-a', 'r1', 1), statement('a2', 'trace-a', 'r1', 3)]
    const current = [CALL, statement('b1', 'trace-a', 'r1', 2), statement('b2', 'trace-a', 'r1', 7)]
    const rows = diffSpans(pinned, current).filter((row) => row.name === 'SELECT 1')
    expect(rows).toHaveLength(2)
    expect(rows.map((row) => row.deltaMs)).toEqual([1, 4])
  })
})

describe('payload diff', () => {
  it('lists only the values that differ, leaving the rest alone', () => {
    const { changes } = diffPayload(
      { args: [{ includeInactive: false, role: 'customer' }], total: 3 },
      { args: [{ includeInactive: true, role: 'customer' }], total: 3 }
    )
    expect(changes.map((change) => change.path)).toEqual(['args[0].includeInactive'])
    expect(changes[0]).toMatchObject({ pinned: 'false', current: 'true' })
  })

  it('treats a key that exists on one side as a shape change, not a value change', () => {
    const { changes } = diffPayload({ args: [{ a: 1 }] }, { args: [{ a: 1, b: 2 }] })
    expect(changes).toHaveLength(0)
  })
})

describe('payload highlighting', () => {
  it('separates JSON keys from string values', () => {
    const tokens = highlightJson('{"name":"Assets","count":3,"ok":true}')
    const key = tokens.find((token) => token.tone === 'key')
    const string = tokens.find((token) => token.tone === 'string')
    const number = tokens.find((token) => token.tone === 'number')
    const literal = tokens.find((token) => token.tone === 'literal')
    expect(key?.text).toBe('"name"')
    expect(string?.text).toBe('"Assets"')
    expect(number?.text).toBe('3')
    expect(literal?.text).toBe('true')
  })

  it('classifies SQL keywords, strings and comments', () => {
    const tokens = highlightSql("SELECT id FROM t WHERE name = 'Assets' -- note")
    expect(tokens.filter((token) => token.tone === 'keyword').map((token) => token.text)).toEqual([
      'SELECT',
      'FROM',
      'WHERE'
    ])
    expect(tokens.find((token) => token.tone === 'string')?.text).toBe("'Assets'")
    expect(tokens.find((token) => token.tone === 'comment')?.text).toBe('-- note')
  })
})

describe('payload flattening', () => {
  it('turns nested payloads into addressable key/value rows', () => {
    const { rows, hidden } = flattenPayload({
      args: [{ includeInactive: false }],
      total: 3,
      tags: ['a', 'b'],
      empty: {},
      missing: null
    })
    expect(hidden).toBe(0)
    expect(rows.map((row) => row.path)).toEqual([
      'args[0].includeInactive',
      'total',
      'tags[0]',
      'tags[1]',
      'empty',
      'missing'
    ])
    expect(rows[0].type).toBe('boolean')
    expect(rows[4].type).toBe('object')
    expect(cellText(rows[2])).toBe('a')
  })

  it('caps a huge payload and reports what it hid', () => {
    const many = Array.from({ length: 400 }, (_, index) => index)
    const { rows, hidden } = flattenPayload(many, 10)
    expect(rows).toHaveLength(10)
    expect(hidden).toBe(390)
  })
})

describe('SQL lint', () => {
  it('flags a wildcard select and a write with no where clause', () => {
    expect(lintSql('SELECT * FROM parties').map((issue) => issue.rule)).toContain('select-star')
    expect(lintSql('DELETE FROM parties').map((issue) => issue.rule)).toContain(
      'write-without-where'
    )
    expect(lintSql('DELETE FROM parties WHERE id = 1')).toHaveLength(0)
  })

  it('caches by statement text, so a re-render does not lint again', () => {
    const sql = 'SELECT * FROM parties'
    const first = lintSql(sql)
    expect(lintSql(sql)).toBe(first)
    expect(lintSql('SELECT * FROM parties')).toBe(first)
  })

  it('flags a leading wildcard but not one inside a string or comment', () => {
    expect(lintSql("SELECT id FROM parties WHERE name LIKE '%acme'").map((i) => i.rule)).toContain(
      'leading-wildcard'
    )
    expect(lintSql("SELECT id FROM t WHERE note = 'like %this'")).toHaveLength(0)
    expect(lintSql('SELECT id FROM t -- where x like %y')).toHaveLength(0)
  })

  it("leaves the app's own statements alone", () => {
    expect(lintSql('SELECT COUNT(*) FROM parties WHERE company_id = 1')).toHaveLength(0)
    expect(
      lintSql('SELECT id, name FROM account_groups WHERE company_id = 1 ORDER BY sort_order')
    ).toHaveLength(0)
  })
})

describe('duration heat', () => {
  it('separates fast, normal, warm and slow work', () => {
    expect(heatColor(0.4)).toBe('var(--success)')
    expect(heatColor(40)).toBe('var(--muted-foreground)')
    expect(heatColor(180)).toBe('var(--warning)')
    expect(heatColor(900)).toBe('var(--destructive)')
  })
})

describe('query capture', () => {
  const tauri = window as unknown as { __TAURI_INTERNALS__?: unknown }
  let teardown: (() => void) | null = null

  afterEach(() => {
    teardown?.()
    teardown = null
    delete tauri.__TAURI_INTERNALS__
    vi.useRealTimers()
    vi.mocked(invoke).mockReset()
    vi.mocked(invoke).mockImplementation(() => Promise.resolve(undefined))
  })

  it('parents each call to its own query, even with two in flight', async () => {
    const records: SpanRecord[] = []
    vi.mocked(invoke).mockImplementation((command, args) => {
      if (command === 'debug_record') {
        records.push(...(args as { records: SpanRecord[] }).records)
      }
      return Promise.resolve(undefined)
    })
    tauri.__TAURI_INTERNALS__ = {}
    vi.useFakeTimers()

    const client = new TracedQueryClient({
      mutationCache: new TracedMutationCache(),
      defaultOptions: { queries: { retry: false } }
    })
    teardown = installDebugCapture(client)

    const request = (channel: string, traceId: string, ms: number): Promise<{ ok: true }> => {
      const handle = beginCall(channel, [], traceId)
      return new Promise<{ ok: true }>((resolve) => {
        setTimeout(() => {
          endCall(handle, { channel }, null)
          resolve({ ok: true })
        }, ms)
      })
    }

    const slow = client.fetchQuery({
      queryKey: ['accounts', 'groups'],
      queryFn: () => request('accounts:groups', 'trace-a', 40)
    })
    const fast = client.fetchQuery({
      queryKey: ['units'],
      queryFn: () => request('units:list', 'trace-b', 10)
    })

    await vi.advanceTimersByTimeAsync(120)
    await Promise.all([slow, fast])

    const post = new MutationObserver(client, {
      mutationKey: ['vouchers', 'post'],
      mutationFn: () => request('vouchers:post', 'trace-m', 5)
    })
    const mutating = post.mutate(undefined)
    await vi.advanceTimersByTimeAsync(20)
    await mutating

    // A call made outside a query has no parent and still reaches the queue.
    const direct = beginCall('identity:status', [], 'trace-c')
    endCall(direct, { ok: true }, null)

    await vi.advanceTimersByTimeAsync(400)

    const queries = records.filter((record) => record.kind === 'query')
    const calls = records.filter((record) => record.kind === 'rpc')
    expect(queries.map((record) => record.name).sort()).toEqual([
      '["accounts","groups"]',
      '["units"]',
      'mutation ["vouchers","post"]'
    ])

    const parentOf = (channel: string): string | undefined => {
      const call = calls.find((record) => record.name === channel)
      return queries.find((record) => record.id === call?.parentId)?.name
    }
    expect(parentOf('accounts:groups')).toBe('["accounts","groups"]')
    expect(parentOf('units:list')).toBe('["units"]')
    expect(parentOf('vouchers:post')).toBe('mutation ["vouchers","post"]')
    expect(calls.find((record) => record.name === 'identity:status')?.parentId).toBeNull()

    const tree = buildTree(records.filter((record) => record.traceId === 'trace-a'))
    expect(tree.map((node) => node.kind)).toEqual(['query'])
    expect(tree[0].children.map((node) => node.name)).toEqual(['accounts:groups'])
    expect(queries.find((record) => record.name === '["units"]')?.traceId).toBe('trace-b')
  })

  it('parents a call made by useQuery, which is the path the app uses', async () => {
    const records: SpanRecord[] = []
    vi.mocked(invoke).mockImplementation((command, args) => {
      if (command === 'debug_record') {
        records.push(...(args as { records: SpanRecord[] }).records)
      }
      return Promise.resolve(undefined)
    })
    tauri.__TAURI_INTERNALS__ = {}

    const client = new TracedQueryClient({
      mutationCache: new TracedMutationCache(),
      defaultOptions: { queries: { retry: false } }
    })
    teardown = installDebugCapture(client)

    const request = (channel: string, traceId: string): Promise<{ ok: true }> => {
      const handle = beginCall(channel, [], traceId)
      return new Promise<{ ok: true }>((resolve) => {
        setTimeout(() => {
          endCall(handle, { ok: true }, null)
          resolve({ ok: true })
        }, 5)
      })
    }

    function Probe(): React.JSX.Element {
      const { data } = useQuery({
        queryKey: ['units', 'probe'],
        queryFn: () => request('units:probe', 'trace-u')
      })
      return <span>{data ? 'ready' : 'loading'}</span>
    }

    render(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>
    )
    expect(await screen.findByText('ready')).toBeInTheDocument()

    await vi.waitFor(() => {
      expect(records.some((record) => record.kind === 'query')).toBe(true)
    })

    const query = records.find((record) => record.kind === 'query')!
    const call = records.find((record) => record.name === 'units:probe')!
    expect(query.name).toBe('["units","probe"]')
    expect(call.parentId).toBe(query.id)
  })
})

describe('debugger page', () => {
  beforeEach(() => {
    clearDebug()
    setPaused(false)
    vi.mocked(invoke).mockClear()
  })

  afterEach(() => {
    clearDebug()
  })

  function sidebar(): HTMLElement {
    return screen.getByRole('complementary', { name: 'Groups' })
  }

  it('groups the calls under the screen they came from', async () => {
    for (const entry of [CALL, COMMAND, STATEMENT]) addSpan(entry)
    renderPage()

    const groups = await screen.findByRole('complementary', { name: 'Groups' })
    expect(within(groups).getByText('Masters · Accounts')).toBeInTheDocument()
    expect(within(groups).getByText('accounts:groups')).toBeInTheDocument()
    expect(within(groups).getByText('1 call')).toBeInTheDocument()
  })

  it('opens the call tree for the selected trace', async () => {
    for (const entry of [CALL, COMMAND, STATEMENT]) addSpan(entry)
    renderPage()

    const tree = await screen.findByRole('tree', { name: 'Spans' })
    expect(within(tree).getAllByRole('treeitem')).toHaveLength(3)
    expect(within(tree).getByText('ui rpc')).toBeInTheDocument()
    expect(within(tree).getByText('rust sql')).toBeInTheDocument()
  })

  it('shows the query that fired the call above it in the tree', async () => {
    const query = span({ id: 'w1', kind: 'query', name: '["accounts","groups"]', startedAt: 999 })
    for (const entry of [query, CALL, COMMAND, STATEMENT]) addSpan(entry)
    renderPage()

    const tree = await screen.findByRole('tree', { name: 'Spans' })
    expect(within(tree).getAllByRole('treeitem')).toHaveLength(4)
    expect(within(tree).getByText('ui query')).toBeInTheDocument()
    expect(within(tree).getByText('["accounts","groups"]')).toBeInTheDocument()
    expect(within(tree).getByText('ui rpc')).toBeInTheDocument()
    expect(within(sidebar()).getByText('accounts:groups')).toBeInTheDocument()
  })

  it('states the waterfall scale in milliseconds', async () => {
    for (const entry of [CALL, COMMAND, STATEMENT]) addSpan(entry)
    renderPage()
    await screen.findByRole('tree', { name: 'Spans' })

    const axis = screen.getByLabelText('Time axis')
    expect(within(axis).getByText('0 ms')).toBeInTheDocument()
    expect(within(axis).getByText('6.00 ms')).toBeInTheDocument()
    expect(within(axis).getByText('12.0 ms')).toBeInTheDocument()
  })

  it('shows the input as a key/value table, with the raw JSON one click away', async () => {
    const user = userEvent.setup()
    for (const entry of [CALL, COMMAND, STATEMENT]) addSpan(entry)
    renderPage()

    await screen.findByRole('tree', { name: 'Spans' })
    expect(screen.getByText('args[0].includeInactive')).toBeInTheDocument()
    expect(screen.getByText('false')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Raw' }))
    expect(screen.getByText('"includeInactive"')).toBeInTheDocument()
  })

  it('flags a risky statement next to the SQL it came from', async () => {
    const user = userEvent.setup()
    const risky = span({
      id: 's3',
      parentId: 's1',
      side: 'backend',
      kind: 'sql',
      name: 'SELECT * FROM parties',
      input: { sql: 'SELECT * FROM parties' },
      output: null,
      stack: undefined
    })
    for (const entry of [CALL, COMMAND, STATEMENT, risky]) addSpan(entry)
    renderPage()

    await screen.findByRole('tree', { name: 'Spans' })
    await user.click(screen.getByRole('button', { name: /SQL 2/ }))
    expect(screen.getByText(/Selects every column/)).toBeInTheDocument()
  })

  it('drills into a statement and lists the SQL of the trace', async () => {
    const user = userEvent.setup()
    for (const entry of [CALL, COMMAND, STATEMENT]) addSpan(entry)
    renderPage()

    const tree = await screen.findByRole('tree', { name: 'Spans' })
    await user.click(
      within(tree).getByText('SELECT id, name FROM account_groups WHERE company_id = 1')
    )

    await user.click(screen.getByRole('button', { name: /SQL 1/ }))
    expect(screen.getAllByText(/FROM account_groups/).length).toBeGreaterThan(0)
  })

  it('shows the JS call stack of a renderer call', async () => {
    const user = userEvent.setup()
    for (const entry of [CALL, COMMAND, STATEMENT]) addSpan(entry)
    renderPage()

    await screen.findByRole('tree', { name: 'Spans' })
    await user.click(screen.getByRole('button', { name: /Stack 2/ }))
    expect(screen.getByText(/queryFn \(accounts\/queries\.ts/)).toBeInTheDocument()
  })

  it('filters the sidebar without disturbing the open trace', async () => {
    const user = userEvent.setup()
    for (const entry of [CALL, COMMAND, STATEMENT]) addSpan(entry)
    addSpan(
      span({
        id: 'r9',
        traceId: 'trace-z',
        name: 'vouchers:post',
        route: '/sales/new',
        startedAt: 5_000
      })
    )
    renderPage()

    await screen.findByText('Sales · New')
    await user.type(screen.getByLabelText('Filter traces'), 'vouchers')
    expect(within(sidebar()).queryByText('Masters · Accounts')).not.toBeInTheDocument()
    expect(within(sidebar()).getByText('Sales · New')).toBeInTheDocument()
  })

  it('grows the inspector when its divider is dragged up', async () => {
    for (const entry of [CALL, COMMAND, STATEMENT]) addSpan(entry)
    renderPage()
    await screen.findByRole('tree', { name: 'Spans' })

    const handle = screen.getByRole('separator', { name: 'Resize inspector' })
    const before = Number(handle.getAttribute('aria-valuenow'))

    fireEvent.pointerDown(handle, { clientY: 500 })
    fireEvent.pointerMove(window, { clientY: 400 })
    fireEvent.pointerUp(window)

    expect(Number(handle.getAttribute('aria-valuenow'))).toBeGreaterThan(before)
  })

  it('marks the active tab, not just styles it', async () => {
    for (const entry of [CALL, COMMAND, STATEMENT]) addSpan(entry)
    renderPage()
    await screen.findByRole('tree', { name: 'Spans' })

    expect(screen.getByRole('button', { name: 'Calls' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Cache' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('hides every call under the chosen duration', async () => {
    const user = userEvent.setup()
    for (const entry of [CALL, COMMAND, STATEMENT]) addSpan(entry)
    addSpan(
      span({
        id: 'r5',
        traceId: 'trace-slow',
        name: 'units:list',
        route: '/masters/units',
        startedAt: 6_000,
        durationMs: 300
      })
    )
    renderPage()

    await screen.findByText('Masters · Units')
    await user.click(screen.getByRole('button', { name: '250ms+' }))

    expect(within(sidebar()).queryByText('Masters · Accounts')).not.toBeInTheDocument()
    expect(within(sidebar()).getByText('Masters · Units')).toBeInTheDocument()
  })

  it('says why the sidebar is empty when the filter hides everything', async () => {
    const user = userEvent.setup()
    for (const entry of [CALL, COMMAND, STATEMENT]) addSpan(entry)
    renderPage()

    await screen.findByRole('complementary', { name: 'Groups' })
    await user.click(screen.getByRole('button', { name: '250ms+' }))

    expect(within(sidebar()).getByText(/Nothing took 250ms or longer/)).toBeInTheDocument()
  })

  it('stops recording while paused', async () => {
    for (const entry of [CALL, COMMAND, STATEMENT]) addSpan(entry)
    renderPage()
    await screen.findByRole('complementary', { name: 'Groups' })

    setPaused(true)
    addSpan(span({ id: 'r7', traceId: 'trace-q', name: 'items:list', route: '/items' }))
    expect(within(sidebar()).queryByText('Items')).not.toBeInTheDocument()
  })

  it('filters the cache tab and heats the events that carry a duration', async () => {
    const user = userEvent.setup()
    addCacheEvent({
      id: 'c1',
      at: 1_000,
      kind: 'query',
      action: 'success',
      key: '["accounts"]',
      status: 'success',
      durationMs: 180
    })
    addCacheEvent({
      id: 'c2',
      at: 1_100,
      kind: 'mutation',
      action: 'pending',
      key: '["vouchers","post"]',
      status: 'pending'
    })
    renderPage()

    await user.click(screen.getByRole('button', { name: 'Cache' }))
    expect(screen.getByText('["accounts"]')).toBeInTheDocument()
    expect(screen.getByText('["vouchers","post"]')).toBeInTheDocument()
    expect(screen.getByText('180.0 ms').getAttribute('style')).toContain('var(--warning)')

    await user.type(screen.getByLabelText('Filter cache events'), 'vouchers')
    expect(screen.queryByText('["accounts"]')).not.toBeInTheDocument()
    expect(screen.getByText('["vouchers","post"]')).toBeInTheDocument()

    await user.clear(screen.getByLabelText('Filter cache events'))
    await user.type(screen.getByLabelText('Filter cache events'), 'nothing')
    expect(screen.getByText('No cache event matches "nothing".')).toBeInTheDocument()
  })

  it('pins a trace, diffs the next one against it, and unpins cleanly', async () => {
    const user = userEvent.setup()
    const sql = 'SELECT id, name FROM account_groups WHERE company_id = 1'

    function capture(
      traceId: string,
      prefix: string,
      startedAt: number,
      callMs: number,
      selected: boolean
    ): SpanRecord[] {
      return [
        span({
          id: `${prefix}q`,
          traceId,
          kind: 'query',
          name: '["accounts","groups"]',
          startedAt,
          durationMs: callMs + 2,
          output: null
        }),
        span({
          id: `${prefix}r`,
          traceId,
          parentId: `${prefix}q`,
          startedAt: startedAt + 1,
          durationMs: callMs,
          input: { args: [{ includeInactive: selected }] },
          output: [{ id: 1, name: selected ? 'Liabilities' : 'Assets' }]
        }),
        span({
          id: `${prefix}c`,
          traceId,
          parentId: `${prefix}r`,
          side: 'backend',
          startedAt: startedAt + 2,
          durationMs: callMs - 1
        }),
        span({
          id: `${prefix}s`,
          traceId,
          parentId: `${prefix}c`,
          side: 'backend',
          kind: 'sql',
          name: sql,
          startedAt: startedAt + 3,
          durationMs: 0.4,
          input: { sql }
        }),
        span({
          id: `${prefix}x`,
          traceId,
          parentId: `${prefix}c`,
          side: 'backend',
          kind: 'sql',
          name: selected ? 'SELECT * FROM parties' : 'SELECT * FROM units',
          startedAt: startedAt + 4,
          durationMs: 0.2,
          input: { sql: selected ? 'SELECT * FROM parties' : 'SELECT * FROM units' }
        })
      ]
    }

    for (const entry of capture('trace-old', 'old', 1_000, 12, false)) addSpan(entry)
    for (const entry of capture('trace-new', 'new', 5_000, 20, true)) addSpan(entry)
    renderPage()

    const groups = await screen.findByRole('complementary', { name: 'Groups' })
    // Newest group first, so the second row is the older capture.
    await user.click(within(groups).getAllByText('accounts:groups')[1])
    await user.click(screen.getByLabelText('Pin this call'))
    expect(screen.getByLabelText(/Pinned accounts:groups/)).toHaveTextContent('accounts:groups')

    await user.click(within(groups).getAllByText('accounts:groups')[0])

    const diff = screen.getByRole('tree', { name: 'Span diff' })
    expect(within(diff).getAllByRole('treeitem')).toHaveLength(6)
    expect(within(diff).getAllByText('+8.00 ms')).toHaveLength(3)
    expect(within(diff).getByText('+66.7%')).toBeInTheDocument()
    expect(within(diff).getByText('added')).toBeInTheDocument()
    expect(within(diff).getByText('removed')).toBeInTheDocument()

    await user.click(within(diff).getAllByText('accounts:groups')[0])
    expect(screen.getByText('input.args[0].includeInactive')).toBeInTheDocument()
    expect(screen.getByText('output[0].name')).toBeInTheDocument()
    expect(screen.getByText('Assets')).toBeInTheDocument()
    expect(screen.getByText('Liabilities')).toBeInTheDocument()

    await user.click(screen.getByLabelText('Unpin trace'))
    expect(screen.queryByRole('tree', { name: 'Span diff' })).not.toBeInTheDocument()
    expect(screen.getByRole('tree', { name: 'Spans' })).toBeInTheDocument()
    expect(screen.queryByLabelText(/Pinned accounts:groups/)).not.toBeInTheDocument()
  })

  it('exports the selected call and names the file it wrote', async () => {
    const user = userEvent.setup()
    for (const entry of [CALL, COMMAND, STATEMENT]) addSpan(entry)
    const written = 'C:\\traces\\debug-2026-12-01.jsonl'
    vi.mocked(invoke).mockResolvedValueOnce(written)
    renderPage()
    await screen.findByRole('tree', { name: 'Spans' })

    await user.click(screen.getByLabelText('Export this call as a trace file'))

    expect(invoke).toHaveBeenCalledWith('debug_export_trace', { traceId: 'trace-a' })
    const saved = await screen.findByText('Saved debug-2026-12-01.jsonl')
    expect(saved).toHaveAttribute('title', written)
  })

  it('writes nothing and says nothing when the save dialog is cancelled', async () => {
    const user = userEvent.setup()
    for (const entry of [CALL, COMMAND, STATEMENT]) addSpan(entry)
    vi.mocked(invoke).mockResolvedValueOnce(null)
    renderPage()
    await screen.findByRole('tree', { name: 'Spans' })

    await user.click(screen.getByLabelText('Export this call as a trace file'))

    expect(invoke).toHaveBeenCalledWith('debug_export_trace', { traceId: 'trace-a' })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByText(/^Saved /)).not.toBeInTheDocument()
  })

  it('reports a failed export instead of pretending it saved', async () => {
    const user = userEvent.setup()
    for (const entry of [CALL, COMMAND, STATEMENT]) addSpan(entry)
    vi.mocked(invoke).mockRejectedValueOnce(new Error('Could not write the trace: denied'))
    renderPage()
    await screen.findByRole('tree', { name: 'Spans' })

    await user.click(screen.getByLabelText('Export this call as a trace file'))

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not write the trace: denied')
    expect(screen.queryByText(/^Saved /)).not.toBeInTheDocument()
  })
})

describe('CPU profiler', () => {
  const CPU_PROFILE = {
    nodes: [
      {
        id: 1,
        callFrame: {
          functionName: '(root)',
          url: '',
          lineNumber: -1,
          columnNumber: -1,
          scriptId: '0'
        },
        children: [2]
      },
      {
        id: 2,
        callFrame: {
          functionName: 'renderTable',
          url: 'http://localhost:5173/src/renderer/src/Table.tsx',
          lineNumber: 10,
          columnNumber: 2,
          scriptId: '1'
        },
        children: []
      }
    ],
    startTime: 0,
    endTime: 10_000,
    samples: [2, 2, 2],
    timeDeltas: [1000, 1000, 1000]
  }

  beforeEach(() => {
    clearDebug()
    setPaused(false)
    vi.mocked(invoke).mockClear()
    vi.mocked(invoke).mockImplementation((command) => {
      if (command === 'debug_recent') return Promise.resolve({ spans: [], cache: [] })
      if (command === 'debug_cpu_status') {
        return Promise.resolve({ recording: false, startedAt: null, samplingIntervalUs: 1000 })
      }
      if (command === 'debug_cpu_start') {
        return Promise.resolve({ recording: true, startedAt: Date.now(), samplingIntervalUs: 1000 })
      }
      if (command === 'debug_cpu_stop') {
        return Promise.resolve({
          profile: CPU_PROFILE,
          startedAt: Date.now() - 3,
          durationMs: 3,
          samplingIntervalUs: 1000
        })
      }
      return Promise.resolve(undefined)
    })
  })

  it('records the app window and names the function that cost the most', async () => {
    const user = userEvent.setup()
    renderPage()

    await user.click(screen.getByRole('button', { name: 'CPU' }))

    expect(await screen.findByText('Sample the main thread')).toBeInTheDocument()
    // The trace controls belong to the Calls tab and must not linger.
    expect(screen.queryByPlaceholderText('Filter by screen or channel')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Start' }))

    expect(await screen.findByText('Recording the app window')).toBeInTheDocument()
    expect(invoke).toHaveBeenCalledWith('debug_cpu_start', { samplingIntervalUs: 1000 })

    await user.click(screen.getByRole('button', { name: 'Stop' }))

    expect(await screen.findByText('Flame chart')).toBeInTheDocument()
    expect(invoke).toHaveBeenCalledWith('debug_cpu_stop')
    const table = screen.getByRole('grid', { name: 'Functions by cost' })
    expect(within(table).getByText('renderTable')).toBeInTheDocument()
    expect(screen.getByText('By function')).toBeInTheDocument()
    expect(screen.getByText(/Most self time:/)).toBeInTheDocument()
  })

  it('keeps the recording when stopping fails, so the run is not lost', async () => {
    const user = userEvent.setup()
    vi.mocked(invoke).mockImplementation((command) => {
      if (command === 'debug_recent') return Promise.resolve({ spans: [], cache: [] })
      if (command === 'debug_cpu_status') {
        return Promise.resolve({ recording: false, startedAt: null, samplingIntervalUs: 1000 })
      }
      if (command === 'debug_cpu_start') {
        return Promise.resolve({ recording: true, startedAt: Date.now(), samplingIntervalUs: 1000 })
      }
      if (command === 'debug_cpu_stop') return Promise.reject(new Error('profiler is busy'))
      return Promise.resolve(undefined)
    })
    renderPage()

    await user.click(screen.getByRole('button', { name: 'CPU' }))
    await user.click(await screen.findByRole('button', { name: 'Start' }))
    await screen.findByText('Recording the app window')
    await user.click(screen.getByRole('button', { name: 'Stop' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('profiler is busy')
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument()
  })

  it('adopts a recording that started before the window opened', async () => {
    const user = userEvent.setup()
    vi.mocked(invoke).mockImplementation((command) => {
      if (command === 'debug_recent') return Promise.resolve({ spans: [], cache: [] })
      if (command === 'debug_cpu_status') {
        return Promise.resolve({
          recording: true,
          startedAt: Date.now() - 2000,
          samplingIntervalUs: 1000
        })
      }
      return Promise.resolve(undefined)
    })
    renderPage()

    await user.click(screen.getByRole('button', { name: 'CPU' }))

    expect(await screen.findByText('Recording the app window')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument()
  })
})
