import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { render, screen, within, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import DebugPage from '@/debug/DebugPage'
import { addSpan, clearDebug, setPaused } from '@/debug/store'
import { buildTree, groupTraces, routeLabel, summarizeTraces, type SpanRecord } from '@/debug/model'
import { highlightJson, highlightSql } from '@/debug/highlight'
import { flattenPayload, cellText } from '@/debug/payload'
import { lintSql } from '@/debug/sql-lint'
import { heatColor } from '@/debug/palette'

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

describe('debugger page', () => {
  beforeEach(() => {
    clearDebug()
    setPaused(false)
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
})
