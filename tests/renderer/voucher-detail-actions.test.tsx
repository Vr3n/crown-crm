import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { VoucherDetailPage } from '@/features/vouchers/pages/VoucherDetailPage'
import { SessionProvider } from '@/context/session-context'
import type { VoucherDetail } from '../../src/shared/contracts/vouchers'

const SESSION = {
  companyId: 1,
  companySlug: 'acme',
  companyName: 'Acme',
  userId: 1,
  userFullName: 'Viren Patel',
  userEmail: 'owner@acme.in',
  roleId: 1,
  roleName: 'Owner',
  isSuper: true,
  permissions: []
}

const BASE: VoucherDetail = {
  id: 1,
  type: 'SALES',
  number: 'INV/0001',
  numberSource: 'INTERNAL',
  date: '2026-12-05',
  dueDate: null,
  partyId: 1,
  partyName: 'Open Traders',
  partyGstin: null,
  narration: null,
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
  taxableMinor: 100000,
  cgstMinor: 9000,
  sgstMinor: 9000,
  igstMinor: 0,
  roundOffMinor: 0,
  totalMinor: 118000,
  lines: [],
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

const originalApi = window.api

function Probe(): React.JSX.Element {
  const location = useLocation()
  return <p>{`ROUTE ${location.pathname}${location.search}`}</p>
}

function renderDetail(detail: VoucherDetail): void {
  window.api = {
    vouchers: { get: vi.fn().mockResolvedValue(detail) },
    identity: { company: vi.fn().mockResolvedValue({ name: 'Acme', stateCode: '27' }) }
  } as unknown as typeof window.api
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <SessionProvider value={SESSION} onSignOut={() => undefined}>
        <MemoryRouter initialEntries={['/vouchers/1']}>
          <Routes>
            <Route path="/vouchers/:id" element={<VoucherDetailPage id={1} />} />
            <Route path="/sales/:id/edit" element={<Probe />} />
            <Route path="/sales/new" element={<Probe />} />
            <Route path="/sales/:id/credit-note" element={<Probe />} />
          </Routes>
        </MemoryRouter>
      </SessionProvider>
    </QueryClientProvider>
  )
}

afterEach(() => {
  window.api = originalApi
})

describe('Voucher detail correction actions', () => {
  it('offers an in-place edit while the filing period is open', async () => {
    const user = userEvent.setup()
    renderDetail(BASE)
    expect(await screen.findByText('Editable until 10 Jan 2027. The invoice number stays fixed.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Edit bill' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Create reference bill' })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Edit bill' }))
    expect(await screen.findByText('ROUTE /sales/1/edit')).toBeInTheDocument()
  })

  it('offers a reference bill and the optional credit note after the lock', async () => {
    const user = userEvent.setup()
    renderDetail({
      ...BASE,
      canEdit: false,
      canReference: true,
      filingStatus: 'FILED'
    })
    expect(
      await screen.findByText('Filed and locked. Corrections use a reference bill.')
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Edit bill' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Create reference bill' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Credit note (optional)' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Create reference bill' }))
    expect(await screen.findByText('ROUTE /sales/new?reference=1')).toBeInTheDocument()
  })
})
