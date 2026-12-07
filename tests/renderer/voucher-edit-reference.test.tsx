import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { VoucherEntryPage } from '@/features/vouchers/pages/VoucherEntryPage'
import type { VoucherDetail } from '../../src/shared/contracts/vouchers'

const DETAIL: VoucherDetail = {
  id: 1,
  type: 'SALES',
  number: 'INV/0001',
  numberSource: 'INTERNAL',
  date: '2026-12-05',
  dueDate: '2026-12-20',
  partyId: 10,
  partyName: 'Open Traders',
  partyGstin: null,
  narration: 'Original narration',
  referenceNo: null,
  placeOfSupplyStateCode: '27',
  status: 'POSTED',
  createdAt: '2026-12-05 10:00:00',
  createdByName: 'Viren',
  postedByName: 'Viren',
  cancelledAt: null,
  cancelledByName: null,
  cancelReason: null,
  audit: [],
  taxableMinor: 20000,
  cgstMinor: 1800,
  sgstMinor: 1800,
  igstMinor: 0,
  roundOffMinor: 0,
  totalMinor: 23600,
  lines: [
    {
      id: 1,
      itemId: 5,
      description: 'Widget',
      hsn: '8471',
      uom: 'nos',
      qtyE4: 20000,
      rateMinor: 10000,
      rateIncludesTax: false,
      discountBps: 0,
      gstRateBps: 1800,
      taxableMinor: 20000,
      taxMinor: 3600,
      totalMinor: 23600,
      godownId: null
    }
  ],
  allocations: [],
  filingPeriodId: 1,
  filingStatus: 'PENDING',
  filingPeriodStatus: 'OPEN',
  filingDueDate: '2027-01-10',
  canEdit: true,
  canReference: false,
  referenceVoucherId: null,
  referenceKind: null,
  referenceNumber: null,
  references: [],
  version: 1
}

const CUSTOMER = {
  id: 10,
  name: 'Open Traders',
  phone: null,
  email: null,
  gstin: null,
  stateCode: '27',
  billingAddress: null,
  notes: null,
  isCustomer: true,
  isSupplier: false,
  groupId: null,
  groupName: null,
  creditDays: 15,
  creditLimitMinor: 0,
  openingBalanceMinor: 0,
  isActive: true,
  balanceMinor: 0
}

const ITEM = {
  id: 5,
  name: 'Widget',
  sku: null,
  hsnSac: '8471',
  uom: 'nos',
  uomId: 1,
  gstRateBps: 1800,
  cessRateBps: 0,
  isService: false,
  salePriceMinor: 10000,
  purchasePriceMinor: 8000,
  salePriceIncludesTax: false,
  purchasePriceIncludesTax: false,
  openingQtyE4: 0,
  openingRateMinor: 0,
  stockQtyE4: 0,
  reorderLevelE4: 0,
  stockGroupId: null,
  stockGroup: null,
  isActive: true
}

const originalApi = window.api

function renderEntry(path: string): void {
  window.api = {
    vouchers: { get: vi.fn().mockResolvedValue(DETAIL) },
    identity: {
      company: vi.fn().mockResolvedValue({ stateCode: '27', roundOffMode: 'INVOICE' })
    },
    parties: { list: vi.fn().mockResolvedValue([CUSTOMER]) },
    items: { list: vi.fn().mockResolvedValue([ITEM]) },
    units: { list: vi.fn().mockResolvedValue([]) }
  } as unknown as typeof window.api
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/sales/:id/edit" element={<VoucherEntryPage type="SALES" />} />
          <Route path="/sales/new" element={<VoucherEntryPage type="SALES" />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  )
}

afterEach(() => {
  window.api = originalApi
})

describe('Voucher edit and reference prefill', () => {
  it('prefills the original bill and keeps the number fixed in edit mode', async () => {
    renderEntry('/sales/1/edit')

    expect(await screen.findByRole('heading', { name: 'Edit sales invoice' })).toBeInTheDocument()
    expect(
      await screen.findByText('Editable until 10 Jan 2027. The invoice number INV/0001 stays fixed.')
    ).toBeInTheDocument()
    expect(await screen.findByDisplayValue('Widget')).toBeInTheDocument()
    expect(screen.getAllByDisplayValue('2').length).toBeGreaterThan(0)
    expect(await screen.findByText('Open Traders')).toBeInTheDocument()
  })

  it('prefills a reference bill as a new document', async () => {
    renderEntry('/sales/new?reference=1')

    expect(await screen.findByRole('heading', { name: 'New sales invoice' })).toBeInTheDocument()
    expect(
      await screen.findByText('Against INV/0001. This is a new sales invoice.')
    ).toBeInTheDocument()
    expect(await screen.findByDisplayValue('Widget')).toBeInTheDocument()
  })

  it('blocks a date in the previous financial year and sets the minimum', async () => {
    renderEntry('/sales/new')

    const today = new Date()
    const fyStart =
      today.getMonth() + 1 >= 4
        ? `${today.getFullYear()}-04-01`
        : `${today.getFullYear() - 1}-04-01`
    const previous = new Date(`${fyStart}T00:00:00`)
    previous.setDate(previous.getDate() - 1)
    const previousIso = previous.toISOString().slice(0, 10)

    const input = await screen.findByLabelText('Voucher date')
    expect(input).toHaveAttribute('min', fyStart)

    fireEvent.change(input, { target: { value: previousIso } })
    expect(
      await screen.findByText(/belong to a previous financial year/)
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Post invoice' })).toBeDisabled()
  })
})
