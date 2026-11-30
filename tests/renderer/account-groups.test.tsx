import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { GroupTree } from '@/features/accounts/components/group-tree'
import { GroupDialog } from '@/features/accounts/components/group-dialog'
import type { AccountGroupRow } from '../../src/shared/contracts/masters'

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

function renderTree(overrides: Partial<React.ComponentProps<typeof GroupTree>> = {}): {
  onSelect: ReturnType<typeof vi.fn>
  onNew: ReturnType<typeof vi.fn>
} {
  const onSelect = vi.fn()
  const onNew = vi.fn()
  render(
    <GroupTree
      groups={GROUPS}
      selectedId={null}
      onSelect={onSelect}
      onNew={onNew}
      onEdit={() => undefined}
      onDelete={() => undefined}
      mayManage
      {...overrides}
    />
  )
  return { onSelect, onNew }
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

afterEach(() => {
  window.api = originalApi
  vi.restoreAllMocks()
})

describe('GroupTree', () => {
  it('shows the hierarchy at the depth the backend returned', () => {
    renderTree()

    expect(screen.getByRole('treeitem', { name: /Assets/ })).toHaveAttribute('aria-level', '1')
    expect(screen.getByRole('treeitem', { name: /Debtors/ })).toHaveAttribute('aria-level', '2')
    expect(screen.getByRole('treeitem', { name: /North Zone/ })).toHaveAttribute('aria-level', '3')
  })

  it('collapses a branch without removing the parent', async () => {
    const user = userEvent.setup()
    renderTree()

    await user.click(screen.getByRole('button', { name: 'Collapse Assets' }))

    expect(screen.getByRole('treeitem', { name: /Assets/ })).toBeInTheDocument()
    expect(screen.queryByRole('treeitem', { name: /Debtors/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('treeitem', { name: /North Zone/ })).not.toBeInTheDocument()
  })

  it('selects a group', async () => {
    const user = userEvent.setup()
    const { onSelect } = renderTree()

    await user.click(screen.getByRole('treeitem', { name: /Debtors/ }))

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
      groups: [group({ id: 1, name: 'Assets', isSystem: true })],
      onDelete
    })

    expect(screen.queryByRole('button', { name: 'Delete Assets' })).not.toBeInTheDocument()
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
