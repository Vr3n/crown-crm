import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { SetupNumberingPage } from '@/features/onboarding/pages/SetupNumberingPage'
import type { NumberingRow } from '@shared/contracts/numbering'

const ROWS: NumberingRow[] = [
  {
    voucherType: 'SALES',
    label: 'Sales invoice',
    series: 'INV',
    prefix: 'INV/',
    suffix: '',
    padding: 4,
    startNumber: 1,
    resetPeriod: 'YEARLY',
    manualOverride: false,
    fy: '2026-27',
    nextNumber: 'INV/0001',
    lastUsed: 0,
    usedCount: 0
  },
  {
    voucherType: 'PURCHASE',
    label: 'Purchase bill',
    series: 'PUR',
    prefix: 'PUR/',
    suffix: '',
    padding: 4,
    startNumber: 1,
    resetPeriod: 'YEARLY',
    manualOverride: false,
    fy: '2026-27',
    nextNumber: 'PUR/0001',
    lastUsed: 0,
    usedCount: 0
  }
]

const originalApi = window.api

function mockApi(numberingSetupAt: string | null = null): void {
  window.api = {
    identity: { company: vi.fn(async () => ({ numberingSetupAt })) },
    numbering: { list: vi.fn(async () => ROWS), update: vi.fn(async () => ROWS) }
  } as unknown as typeof window.api
}

function LocationProbe(): React.JSX.Element {
  const location = useLocation()
  return <p data-testid="location">{`${location.pathname}${location.search}`}</p>
}

function renderSetup(path = '/setup/numbering'): void {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
  })
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/setup/numbering" element={<SetupNumberingPage />} />
          <Route path="/import/excel" element={<LocationProbe />} />
          <Route path="/" element={<p>Dashboard</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  )
}

beforeEach(() => {
  window.api = originalApi
})

afterEach(() => {
  window.api = originalApi
})

describe('Setup numbering first run', () => {
  it('asks about importing before it shows the numbering form', async () => {
    mockApi()
    renderSetup()

    expect(
      await screen.findByRole('heading', { name: /bring your books with you/i })
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /import from excel/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /start with blank books/i })).toBeInTheDocument()
    expect(screen.queryByLabelText('Sales invoice series')).toBeNull()
  })

  it('reveals the numbering form when the user starts with blank books', async () => {
    const user = userEvent.setup()
    mockApi()
    renderSetup()

    await user.click(await screen.findByRole('button', { name: /start with blank books/i }))

    expect(await screen.findByLabelText('Sales invoice series')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /import from excel/i })).toBeNull()
  })

  it('shows the derived banner and the form after an import', async () => {
    mockApi()
    renderSetup('/setup/numbering?imported=1&derived=1')

    expect(
      await screen.findByText(/your sales numbering was aligned with the imported invoices/i)
    ).toBeInTheDocument()
    expect(await screen.findByLabelText('Sales invoice series')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /save numbering/i })).toBeInTheDocument()
  })

  it('sends the import choice to the onboarding importer', async () => {
    const user = userEvent.setup()
    mockApi()
    renderSetup()

    await user.click(await screen.findByRole('button', { name: /import from excel/i }))

    expect(await screen.findByTestId('location')).toHaveTextContent(
      '/import/excel?onboarding=1'
    )
  })

  it('skips the question once numbering was saved', async () => {
    mockApi('2026-05-01T10:00:00.000Z')
    renderSetup()

    expect(await screen.findByLabelText('Sales invoice series')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /start with blank books/i })).toBeNull()
  })
})
