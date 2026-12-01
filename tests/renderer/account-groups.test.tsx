import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { GroupTree, type GroupTreeProps } from '@/features/accounts/components/group-tree'
import { GroupDialog } from '@/features/accounts/components/group-dialog'
import { StockGroupDialog } from '@/features/stock/components/stock-group-dialog'
import type { AccountGroupRow, StockGroupRow } from '../../src/shared/contracts/masters'

const originalApi = window.api

function group(overrides: Partial<AccountGroupRow>): AccountGroupRow {
  return {
    id: 1,
    name: 'Assets',
    parentId: null,
    nature: 'ASSET',
    sortOrder: 1,
    isSystem: false,
    isActive: true,
    depth: 0,
    accountCount: 0,
    childCount: 0,
    ...overrides
  }
}

const GROUPS: AccountGroupRow[] = [
  group({ id: 1, name: 'Assets', childCount: 1 }),
  group({ id: 2, name: 'Debtors', parentId: 1, depth: 1, childCount: 1 }),
  group({ id: 3, name: 'North Zone', parentId: 2, depth: 2, accountCount: 4 })
]

function stockGroup(overrides: Partial<StockGroupRow>): StockGroupRow {
  return {
    id: 101,
    name: 'Packaged goods',
    parentId: null,
    isActive: true,
    depth: 0,
    itemCount: 0,
    childCount: 0,
    ...overrides
  }
}

const STOCK_GROUPS: StockGroupRow[] = [
  stockGroup({ id: 101, name: 'Packaged goods', childCount: 1, itemCount: 2 }),
  stockGroup({ id: 102, name: 'Rice', parentId: 101, depth: 1, itemCount: 5 })
]

function renderTree(overrides: Partial<GroupTreeProps<AccountGroupRow>> = {}): {
  onSelect: ReturnType<typeof vi.fn>
  onNew: ReturnType<typeof vi.fn>
} {
  const onSelect = vi.fn()
  const onNew = vi.fn()
  render(
    <GroupTree
      rows={GROUPS}
      title="Groups"
      subtitle="3 groups"
      ariaLabel="Chart of accounts groups"
      selectedId={null}
      onSelect={onSelect}
      onNew={onNew}
      onEdit={() => undefined}
      onDelete={() => undefined}
      mayManage
      countNoun="account"
      countOf={(row) => row.accountCount}
      meta={(row) => row.nature}
      readOnly={(row) => row.isSystem}
      {...overrides}
    />
  )
  return { onSelect, onNew }
}

function renderStockTree(): void {
  render(
    <GroupTree
      rows={STOCK_GROUPS}
      title="Groups"
      subtitle="2 stock groups"
      ariaLabel="Stock groups"
      selectedId={101}
      onSelect={() => undefined}
      onNew={() => undefined}
      onEdit={() => undefined}
      onDelete={() => undefined}
      mayManage
      countNoun="item"
      countOf={(row) => row.itemCount}
    />
  )
}

function renderDialog(target: AccountGroupRow | null = null): {
  onSaved: ReturnType<typeof vi.fn>
} {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const onSaved = vi.fn()
  render(
    <QueryClientProvider client={client}>
      <GroupDialog
        open
        onOpenChange={() => undefined}
        groups={GROUPS}
        target={target}
        defaultParentId={null}
        onSaved={onSaved}
      />
    </QueryClientProvider>
  )
  return { onSaved }
}

function renderStockDialog(target: StockGroupRow | null = null): {
  onSaved: ReturnType<typeof vi.fn>
} {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const onSaved = vi.fn()
  render(
    <QueryClientProvider client={client}>
      <StockGroupDialog
        open
        onOpenChange={() => undefined}
        groups={STOCK_GROUPS}
        target={target}
        defaultParentId={null}
        onSaved={onSaved}
      />
    </QueryClientProvider>
  )
  return { onSaved }
}

function treeRow(name: RegExp | string): HTMLElement {
  return screen.getByRole('treeitem', { name })
}

afterEach(() => {
  window.api = originalApi
  vi.restoreAllMocks()
})

describe('GroupTree', () => {
  it('shows the hierarchy at the depth the backend returned', () => {
    renderTree()

    expect(treeRow(/Assets/)).toHaveAttribute('aria-level', '1')
    expect(treeRow(/Debtors/)).toHaveAttribute('aria-level', '2')
    expect(treeRow(/North Zone/)).toHaveAttribute('aria-level', '3')
  })

  it('collapses a branch without removing the parent', async () => {
    const user = userEvent.setup()
    renderTree()

    await user.click(screen.getByRole('button', { name: 'Collapse Assets' }))

    expect(treeRow(/Assets/)).toBeInTheDocument()
    expect(screen.queryByRole('treeitem', { name: /Debtors/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('treeitem', { name: /North Zone/ })).not.toBeInTheDocument()
  })

  it('selects a group', async () => {
    const user = userEvent.setup()
    const { onSelect } = renderTree()

    await user.click(treeRow(/Debtors/))

    expect(onSelect).toHaveBeenCalledWith(2)
  })

  it('offers a new child under the selected group', async () => {
    const user = userEvent.setup()
    const { onNew } = renderTree({ selectedId: 2 })

    await user.click(screen.getByRole('button', { name: 'New group' }))

    expect(onNew).toHaveBeenCalledWith(2)
  })

  it('does not offer delete for a primary group', () => {
    const onDelete = vi.fn()
    renderTree({
      selectedId: 1,
      rows: [group({ id: 1, name: 'Assets', isSystem: true })],
      onDelete
    })

    expect(screen.queryByRole('button', { name: 'Delete Assets' })).not.toBeInTheDocument()
  })

  it('keeps one row tabbable so Tab enters and leaves the tree once', async () => {
    const user = userEvent.setup()
    renderTree({ mayManage: false })

    await user.tab()

    expect(treeRow(/Assets/)).toHaveFocus()
    expect(
      screen.getAllByRole('treeitem').filter((row) => row.getAttribute('tabindex') === '0')
    ).toHaveLength(1)
    expect(treeRow(/Debtors/)).toHaveAttribute('tabindex', '-1')
  })

  it('moves between visible rows with Up and Down', async () => {
    const user = userEvent.setup()
    renderTree()
    treeRow(/Assets/).focus()

    await user.keyboard('{ArrowDown}')
    expect(treeRow(/Debtors/)).toHaveFocus()

    await user.keyboard('{ArrowDown}')
    expect(treeRow(/North Zone/)).toHaveFocus()

    await user.keyboard('{ArrowUp}')
    expect(treeRow(/Debtors/)).toHaveFocus()
  })

  it('expands with Right, then enters the first child', async () => {
    const user = userEvent.setup()
    renderTree()
    treeRow(/Assets/).focus()
    await user.keyboard('{ArrowLeft}')
    expect(screen.queryByRole('treeitem', { name: /Debtors/ })).not.toBeInTheDocument()

    await user.keyboard('{ArrowRight}')

    expect(treeRow(/Assets/)).toHaveFocus()
    expect(treeRow(/Debtors/)).toBeInTheDocument()

    await user.keyboard('{ArrowRight}')

    expect(treeRow(/Debtors/)).toHaveFocus()
  })

  it('collapses with Left, then moves to the parent', async () => {
    const user = userEvent.setup()
    renderTree()
    treeRow(/Debtors/).focus()

    await user.keyboard('{ArrowLeft}')

    expect(treeRow(/Debtors/)).toHaveFocus()
    expect(screen.queryByRole('treeitem', { name: /North Zone/ })).not.toBeInTheDocument()

    await user.keyboard('{ArrowLeft}')

    expect(treeRow(/Assets/)).toHaveFocus()
  })

  it('jumps to the first and last visible row with Home and End', async () => {
    const user = userEvent.setup()
    renderTree()
    treeRow(/Debtors/).focus()

    await user.keyboard('{End}')
    expect(treeRow(/North Zone/)).toHaveFocus()

    await user.keyboard('{Home}')
    expect(treeRow(/Assets/)).toHaveFocus()
  })

  it('moves focus to the parent when the focused branch collapses', async () => {
    const user = userEvent.setup()
    renderTree()
    treeRow(/North Zone/).focus()

    await user.click(screen.getByRole('button', { name: 'Collapse Assets' }))

    expect(treeRow(/Assets/)).toHaveFocus()
  })
})

describe('GroupTree with stock rows', () => {
  it('renders item counts through the row slots', () => {
    renderStockTree()

    expect(treeRow(/Packaged goods/)).toHaveAttribute('aria-level', '1')
    expect(treeRow(/Rice/)).toHaveAttribute('aria-level', '2')
    expect(screen.getByText('1 subgroup · 2 items')).toBeInTheDocument()
  })
})

describe('GroupDialog', () => {
  it('creates a primary group with its explicit nature', async () => {
    const user = userEvent.setup()
    const groupCreate = vi.fn().mockResolvedValue(group({ id: 9, name: 'New Assets' }))
    window.api = { accounts: { groupCreate } } as unknown as typeof window.api
    const { onSaved } = renderDialog()

    await user.type(screen.getByRole('textbox', { name: /^Name/ }), 'New Assets')
    await user.click(screen.getByRole('button', { name: 'Add group' }))

    await waitFor(() =>
      expect(groupCreate).toHaveBeenCalledWith({
        name: 'New Assets',
        parentId: null,
        nature: 'ASSET'
      })
    )
    expect(onSaved).toHaveBeenCalled()
  })

  it('inherits the parent instead of asking for a nature', async () => {
    const user = userEvent.setup()
    const groupCreate = vi.fn().mockResolvedValue(group({ id: 9, name: 'Receivables' }))
    window.api = { accounts: { groupCreate } } as unknown as typeof window.api
    renderDialog()

    await user.type(screen.getByRole('textbox', { name: /^Name/ }), 'Receivables')
    await user.click(screen.getByRole('combobox', { name: 'Parent' }))
    const debtorsOption = (await screen.findAllByRole('option')).find((option) =>
      option.textContent?.includes('Debtors')
    )
    expect(debtorsOption).toBeTruthy()
    await user.click(debtorsOption!)
    await user.click(screen.getByRole('button', { name: 'Add group' }))

    await waitFor(() =>
      expect(groupCreate).toHaveBeenCalledWith({
        name: 'Receivables',
        parentId: 2
      })
    )
  })

  it('does not offer the group itself or its descendants as a parent', async () => {
    const user = userEvent.setup()
    renderDialog(GROUPS[0])

    await user.click(screen.getByRole('combobox', { name: 'Parent' }))

    expect(screen.queryByText('Assets')).not.toBeInTheDocument()
    expect(screen.queryByText('Debtors')).not.toBeInTheDocument()
    expect(screen.queryByText('North Zone')).not.toBeInTheDocument()
    expect(screen.getAllByText('No parent (primary group)').length).toBeGreaterThan(0)
  })

  it('refuses a blank name before calling the API', async () => {
    const user = userEvent.setup()
    const groupCreate = vi.fn()
    window.api = { accounts: { groupCreate } } as unknown as typeof window.api
    renderDialog()

    await user.click(screen.getByRole('button', { name: 'Add group' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Account group name is required')
    expect(groupCreate).not.toHaveBeenCalled()
  })

  it('renames an existing group and keeps its identity', async () => {
    const user = userEvent.setup()
    const groupUpdate = vi.fn().mockResolvedValue(group({ id: 2, name: 'Receivables' }))
    window.api = { accounts: { groupUpdate } } as unknown as typeof window.api
    renderDialog(GROUPS[1])

    const name = await screen.findByRole('textbox', { name: /^Name/ })
    await user.clear(name)
    await user.type(name, 'Receivables')
    await user.click(screen.getByRole('button', { name: 'Save group' }))

    await waitFor(() =>
      expect(groupUpdate).toHaveBeenCalledWith({
        id: 2,
        name: 'Receivables',
        parentId: 1,
        isActive: true
      })
    )
  })
})

describe('StockGroupDialog', () => {
  it('creates a top-level group without a nature', async () => {
    const user = userEvent.setup()
    const create = vi.fn().mockResolvedValue(stockGroup({ id: 103, name: 'Loose grain' }))
    window.api = { stockGroups: { create } } as unknown as typeof window.api
    const { onSaved } = renderStockDialog()

    await user.type(screen.getByRole('textbox', { name: /^Name/ }), 'Loose grain')
    await user.click(screen.getByRole('button', { name: 'Add group' }))

    await waitFor(() =>
      expect(create).toHaveBeenCalledWith({ name: 'Loose grain', parentId: null })
    )
    expect(onSaved).toHaveBeenCalled()
  })

  it('creates a child under the chosen parent', async () => {
    const user = userEvent.setup()
    const create = vi.fn().mockResolvedValue(stockGroup({ id: 103, name: 'Basmati' }))
    window.api = { stockGroups: { create } } as unknown as typeof window.api
    renderStockDialog()

    await user.type(screen.getByRole('textbox', { name: /^Name/ }), 'Basmati')
    await user.click(screen.getByRole('combobox', { name: 'Parent' }))
    const option = (await screen.findAllByRole('option')).find((entry) =>
      entry.textContent?.includes('Rice')
    )
    expect(option).toBeTruthy()
    await user.click(option!)
    await user.click(screen.getByRole('button', { name: 'Add group' }))

    await waitFor(() => expect(create).toHaveBeenCalledWith({ name: 'Basmati', parentId: 102 }))
  })

  it('renames, reparents and never offers the group itself as a parent', async () => {
    const user = userEvent.setup()
    const update = vi
      .fn()
      .mockResolvedValue(stockGroup({ id: 102, name: 'Basmati', parentId: null }))
    window.api = { stockGroups: { update } } as unknown as typeof window.api
    renderStockDialog(STOCK_GROUPS[1])

    await user.click(screen.getByRole('combobox', { name: 'Parent' }))
    const options = await screen.findAllByRole('option')
    expect(options.some((option) => option.textContent?.includes('Rice'))).toBe(false)
    const packaged = options.find((option) => option.textContent?.includes('Packaged goods'))
    const root = options.find((option) => option.textContent?.includes('No parent'))
    expect(packaged).toBeTruthy()
    expect(root).toBeTruthy()
    await user.click(root!)

    const name = await screen.findByRole('textbox', { name: /^Name/ })
    await user.clear(name)
    await user.type(name, 'Basmati')
    await user.click(screen.getByRole('button', { name: 'Save group' }))

    await waitFor(() =>
      expect(update).toHaveBeenCalledWith({
        id: 102,
        name: 'Basmati',
        parentId: null,
        isActive: true
      })
    )
  })

  it('refuses a blank name before calling the API', async () => {
    const user = userEvent.setup()
    const create = vi.fn()
    window.api = { stockGroups: { create } } as unknown as typeof window.api
    renderStockDialog()

    await user.click(screen.getByRole('button', { name: 'Add group' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Stock group name is required')
    expect(create).not.toHaveBeenCalled()
  })
})
