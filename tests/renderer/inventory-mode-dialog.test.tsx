import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { InventoryModeDialog } from '@/features/company/components/inventory-mode-dialog'
import type { InventoryStatus } from '../../src/shared/contracts/inventory'
import type { ItemRow } from '../../src/shared/contracts/masters'

const originalApi = window.api

const ITEM: ItemRow = {
  id: 7,
  name: 'Basmati Rice',
  sku: null,
  hsnSac: '1006',
  uom: 'kg',
  uomId: 1,
  gstRateBps: 500,
  cessRateBps: 0,
  isService: false,
  tracksInventory: true,
  salePriceMinor: 12_000,
  purchasePriceMinor: 8_000,
  salePriceIncludesTax: true,
  purchasePriceIncludesTax: false,
  openingQtyE4: 0,
  openingRateMinor: 0,
  stockQtyE4: 0,
  reorderLevelE4: 0,
  stockGroupId: null,
  stockGroup: null,
  isActive: true
}

function status(overrides: Partial<InventoryStatus> = {}): InventoryStatus {
  return {
    mode: 'TRACKED',
    changedAt: null,
    stockValueMinor: 175_000,
    lastTransition: null,
    ...overrides
  }
}

function renderDialog(
  current: InventoryStatus,
  onOpenChange = vi.fn()
): ReturnType<typeof vi.fn> {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <InventoryModeDialog
        open
        onOpenChange={onOpenChange}
        status={current}
        items={[ITEM]}
      />
    </QueryClientProvider>
  )
  return onOpenChange
}

beforeEach(() => {
  window.api = {
    inventory: {
      transition: vi.fn().mockResolvedValue(status({ mode: 'NONE' }))
    }
  } as unknown as typeof window.api
})

afterEach(() => {
  window.api = originalApi
})

describe('InventoryModeDialog', () => {
  it('freezes the balance by default when stopping stock tracking', async () => {
    const user = userEvent.setup()
    const onOpenChange = renderDialog(status())

    expect(screen.getByRole('button', { name: 'Stop tracking stock' })).toBeInTheDocument()
    expect(screen.getByText('Freeze it')).toBeInTheDocument()
    expect(screen.getByText('Move it to cost of goods sold')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Stop tracking stock' }))

    await waitFor(() => expect(window.api.inventory.transition).toHaveBeenCalledTimes(1))
    expect(window.api.inventory.transition).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'NONE',
        treatment: 'FREEZE',
        effectiveDate: expect.any(String)
      })
    )
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
  })

  it('can move the balance to cost of goods sold instead', async () => {
    const user = userEvent.setup()
    renderDialog(status())

    await user.click(screen.getByRole('radio', { name: /Move it to cost of goods sold/ }))
    await user.click(screen.getByRole('button', { name: 'Stop tracking stock' }))

    await waitFor(() =>
      expect(window.api.inventory.transition).toHaveBeenCalledWith(
        expect.objectContaining({ treatment: 'RECLASSIFY' })
      )
    )
  })

  it('posts a counted opening stock when starting tracking', async () => {
    const user = userEvent.setup()
    renderDialog(status({ mode: 'NONE', stockValueMinor: 0 }))

    expect(screen.getByRole('button', { name: 'Start tracking stock' })).toBeInTheDocument()
    const qty = screen.getByLabelText('Basmati Rice opening quantity')
    await user.type(qty, '5')
    await user.click(screen.getByRole('button', { name: 'Start tracking stock' }))

    await waitFor(() => expect(window.api.inventory.transition).toHaveBeenCalledTimes(1))
    expect(window.api.inventory.transition).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'TRACKED',
        openingStock: [{ itemId: 7, qtyE4: 50_000, rateMinor: 8_000 }]
      })
    )
  })

  it('refuses an empty opt-in until the zero count is confirmed', async () => {
    const user = userEvent.setup()
    renderDialog(status({ mode: 'NONE', stockValueMinor: 0 }))

    await user.click(screen.getByRole('button', { name: 'Start tracking stock' }))

    expect(
      await screen.findByText('Enter the opening stock or confirm the count is zero')
    ).toBeInTheDocument()
    expect(window.api.inventory.transition).not.toHaveBeenCalled()
  })
})
