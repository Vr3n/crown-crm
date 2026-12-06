import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { FilingQueue } from '@/features/filing/components/filing-queue'
import type { FilingPeriod } from '../../src/shared/contracts/vouchers'

const PERIOD: FilingPeriod = {
  id: 7,
  periodStart: '2026-12-01',
  periodEnd: '2026-12-31',
  dueDate: '2027-01-10',
  status: 'OPEN',
  filedAt: null,
  filedBy: null,
  bills: [
    {
      id: 1,
      type: 'SALES',
      number: 'INV/0001',
      date: '2026-12-05',
      partyName: 'Open Traders',
      taxableMinor: 100000,
      taxMinor: 18000,
      totalMinor: 118000,
      status: 'POSTED',
      filingStatus: 'PENDING',
      referenceVoucherId: null,
      canEdit: true,
      canReference: false
    },
    {
      id: 2,
      type: 'PURCHASE',
      number: 'SUP-001',
      date: '2026-12-05',
      partyName: 'Supply Co',
      taxableMinor: 80000,
      taxMinor: 14400,
      totalMinor: 94400,
      status: 'POSTED',
      filingStatus: 'PENDING',
      referenceVoucherId: null,
      canEdit: true,
      canReference: false
    }
  ],
  totals: {
    bills: 2,
    filed: 0,
    taxableMinor: 180000,
    taxMinor: 32400,
    totalMinor: 212400
  }
}

const originalApi = window.api

function renderQueue(period: FilingPeriod = PERIOD): {
  markFiled: ReturnType<typeof vi.fn>
  unmarkFiled: ReturnType<typeof vi.fn>
} {
  const markFiled = vi.fn().mockResolvedValue({ period: { ...period, status: 'FILED' } })
  const unmarkFiled = vi.fn().mockResolvedValue({ period: { ...period, status: 'OPEN' } })
  window.api = {
    filing: {
      queue: vi.fn().mockResolvedValue([period]),
      markFiled,
      unmarkFiled
    }
  } as unknown as typeof window.api
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <FilingQueue />
      </MemoryRouter>
    </QueryClientProvider>
  )
  return { markFiled, unmarkFiled }
}

afterEach(() => {
  window.api = originalApi
})

describe('GST filing queue', () => {
  it('separates sales and purchase lists and marks the period filed', async () => {
    const user = userEvent.setup()
    const { markFiled } = renderQueue()

    expect(await screen.findByText('GST filing queue')).toBeInTheDocument()
    expect(await screen.findByText('December 2026')).toBeInTheDocument()
    expect(screen.getByText('INV/0001')).toBeInTheDocument()
    expect(screen.queryByText('SUP-001')).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Purchases' }))
    expect(await screen.findByText('SUP-001')).toBeInTheDocument()
    expect(screen.queryByText('INV/0001')).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Mark period filed' }))
    await waitFor(() =>
      expect(markFiled).toHaveBeenCalledWith(
        expect.objectContaining({ periodId: 7, requestId: expect.any(String) })
      )
    )
  })

  it('offers unmark when the period is already filed', async () => {
    const user = userEvent.setup()
    const filed: FilingPeriod = {
      ...PERIOD,
      status: 'FILED',
      filedAt: '2026-12-07 10:00:00',
      bills: PERIOD.bills.map((bill) => ({ ...bill, filingStatus: 'FILED' })),
      totals: { ...PERIOD.totals, filed: 2 }
    }
    const { unmarkFiled } = renderQueue(filed)

    expect(await screen.findByText(/Filed on/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Unmark filed' }))
    await waitFor(() =>
      expect(unmarkFiled).toHaveBeenCalledWith(
        expect.objectContaining({ periodId: 7, requestId: expect.any(String) })
      )
    )
  })
})
