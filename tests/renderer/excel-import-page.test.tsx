import { describe, expect, it } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent, { type UserEvent } from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import * as XLSX from 'xlsx'
import { ExcelImportPage } from '@/features/imports/pages/ExcelImportPage'
import { createDemoRuntime } from '@/features/imports/lib/demo-runtime'
import type { ImportRuntime } from '@/features/imports/lib/runtime'
import type { CreateAccountGroupInput } from '@shared/contracts/masters'
import type { NumberingRow, UpdateNumberingInput } from '@shared/contracts/numbering'

function renderPage(
  runtime: ImportRuntime = createDemoRuntime(),
  path = '/import/excel'
): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <ExcelImportPage runtime={runtime} />
      </MemoryRouter>
    </QueryClientProvider>
  )
}

function xlsxFile(sheets: { name: string; rows: unknown[][] }[], fileName: string): File {
  const workbook = XLSX.utils.book_new()
  for (const sheet of sheets) {
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(sheet.rows), sheet.name)
  }
  const buffer = XLSX.write(workbook, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer
  return new File([buffer], fileName, {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  })
}

function recordingRuntime(): {
  runtime: ImportRuntime
  created: { id: number; name: string; parentId: number | null }[]
  parties: { name: string; groupId?: number }[]
} {
  const base = createDemoRuntime()
  const created: { id: number; name: string; parentId: number | null }[] = []
  const parties: { name: string; groupId?: number }[] = []
  return {
    created,
    parties,
    runtime: {
      ...base,
      createGroup: async (input: CreateAccountGroupInput) => {
        const row = await base.createGroup(input)
        created.push({ id: row.id, name: input.name, parentId: input.parentId ?? null })
        return row
      },
      createParty: async (input) => {
        parties.push({ name: input.name, groupId: input.groupId ?? undefined })
        return base.createParty(input)
      }
    }
  }
}

const BILL_HEADER = ['Bill No', 'Date', 'Supplier', 'Item', 'Qty', 'Rate', 'GST %', 'Group']

async function openSample(user: UserEvent): Promise<void> {
  renderPage()
  await user.click(screen.getByRole('button', { name: /try the sample/i }))
  await screen.findByRole('heading', { name: 'Sheet and range' })
}

describe('Excel importer page', () => {
  it('imports the sample purchase workbook end to end', async () => {
    const user = userEvent.setup()
    renderPage()

    expect(screen.getByRole('heading', { name: 'Import from Excel' })).toBeInTheDocument()
    expect(screen.getByText(/demo data/i)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /try the sample/i }))
    expect(await screen.findByRole('heading', { name: 'Sheet and range' })).toBeInTheDocument()
    expect(screen.getByText(/11 data rows/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /map columns/i }))
    expect(await screen.findByRole('heading', { name: 'Match your columns' })).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Column for Supplier' })).toHaveValue('2')
    expect(screen.getByRole('combobox', { name: 'Column for Supplier bill no.' })).toHaveValue('0')

    await user.click(screen.getByRole('button', { name: /check rows/i }))
    expect(
      await screen.findByRole('heading', { name: 'Purchase bills to create' })
    ).toBeInTheDocument()
    expect(screen.getByText('Will be created as a new supplier')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Account groups' })).toBeInTheDocument()
    expect(screen.getByText(/5 to create, 2 already in your books and reused/i)).toBeInTheDocument()

    const importButton = screen.getByRole('button', { name: /import 8 purchase bills/i })
    await waitFor(() => expect(importButton).toBeEnabled())
    await user.click(importButton)

    expect(
      await screen.findByRole('heading', { name: '8 purchase bills posted' }, { timeout: 10_000 })
    ).toBeInTheDocument()
    const newSuppliers = screen.getAllByText('New suppliers').find((node) => node.tagName === 'P')
    expect(newSuppliers?.parentElement?.textContent).toContain('1')
    expect(
      screen.getByText('Account groups: 5 created, 2 already existed and were reused.')
    ).toBeInTheDocument()
  })

  it('blocks on an unresolved supplier and clears when the user chooses create', async () => {
    const user = userEvent.setup()
    await openSample(user)

    await user.click(screen.getByRole('button', { name: /map columns/i }))
    await screen.findByRole('heading', { name: 'Match your columns' })
    await user.click(screen.getByRole('checkbox', { name: /create suppliers that do not exist/i }))
    await user.click(screen.getByRole('button', { name: /check rows/i }))

    await screen.findByRole('heading', { name: 'Purchase bills to create' })
    const importButton = screen.getByRole('button', { name: /import 8 purchase bills/i })
    expect(importButton).toBeDisabled()
    expect(screen.getAllByText(/is not in your parties/i).length).toBeGreaterThan(0)

    const select = screen.getByRole('combobox', {
      name: 'Match New Supplier Co to a supplier'
    })
    expect(select).toHaveValue('')
    await user.selectOptions(select, 'create')

    await waitFor(() =>
      expect(screen.getByRole('button', { name: /import 8 purchase bills/i })).toBeEnabled()
    )
  })

  it('reads a real xlsx file through the upload input', async () => {
    const user = userEvent.setup()
    const worksheet = XLSX.utils.aoa_to_sheet([
      ['Bill No', 'Date', 'Supplier', 'Item', 'Qty', 'Rate', 'GST %'],
      ['A-1', '05-04-2026', 'Sharma Traders', 'SSD 256GB', 1, 100, 18],
      ['A-1', '05-04-2026', 'Sharma Traders', 'USB-C Cable', 2, 50, 18]
    ])
    const workbook = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Bills')
    const buffer = XLSX.write(workbook, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer
    const file = new File([buffer], 'bills.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    })

    renderPage()
    await user.upload(screen.getByLabelText('Choose an Excel file'), file)
    expect(await screen.findByRole('heading', { name: 'Sheet and range' })).toBeInTheDocument()
    expect(screen.getByText(/2 data rows/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /map columns/i }))
    await screen.findByRole('heading', { name: 'Match your columns' })
    await user.click(screen.getByRole('button', { name: /check rows/i }))
    expect(
      await screen.findByRole('heading', { name: 'Purchase bills to create' })
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /import 1 purchase bill/i })).toBeInTheDocument()
  })

  it('reads a Tally print register through the upload input and shows the adapter note', async () => {
    const user = userEvent.setup()
    const file = xlsxFile(
      [
        {
          name: 'Bill 1',
          rows: [
            ['Tax Invoice Original - Buyers Copy'],
            ['Crown Info Tech', null, null, 'Invoice No.', null, null, 'Dated'],
            ['Address', null, null, 'T-1', null, null, '05.04.2026'],
            ['Address', null, null, 'Delivery Note', null, null, 'Mode of Payment'],
            ['Address', null, null, null, null, null, null],
            ['Pin', null, null, 'Supplier Ref.', null, null, 'Other Reference'],
            ['Phone', null, null, null, null, null, null],
            ['GST/UIN NO: 27ABQPP9226J1ZX', null, null, 'Buyer Order No.', null, null, 'Dated'],
            ['Buyer:', null, null, null, null, null, null],
            ['Sharma Traders', null, null, 'Despatch Doc No.', null, null, 'Delivery Note Date'],
            ['Address line 1', null, null, null, null, null, null],
            ['Address line 2', null, null, 'Despatched Through', null, null, 'Terms of Delivery'],
            ['Address line 3', null, null, null, null, null, null],
            ['State Code : Maharashtra - 27', null, null, 'Place of Delivery', null, null, null],
            ['Mob', null, null, null, null, null, null],
            ["BUYER'S GST NO:", null, null, null, null, null, null],
            ['27AABCS1234C1ZX', null, null, null, null, null, null],
            ['S.N', 'Description of Goods', 'HSN NO.', 'QTY', 'RATE', null, 'Amount'],
            [1, 'SSD 256GB', 8523, 1, null, 100, 100],
            [null, null, null, 'CGST', 9, '%', 9],
            [null, null, null, 'SGST', 9, '%', 9],
            [null, null, null, 'Total', null, 118, 118]
          ]
        }
      ],
      'synthetic-tally-2026-27.xlsx'
    )

    renderPage()
    await user.upload(screen.getByLabelText('Choose an Excel file'), file)
    await screen.findByRole('heading', { name: 'Sheet and range' })
    expect(screen.getByText('Tally print register')).toBeInTheDocument()
    expect(
      screen.getByText(/Combined 1 invoice sheet into one register of 1 bill/i)
    ).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /Tally register/ })).toBeInTheDocument()
    expect(screen.getByText(/1 data row/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /map columns/i }))
    await screen.findByRole('heading', { name: 'Match your columns' })
    await user.click(screen.getByRole('button', { name: /check rows/i }))
    expect(
      await screen.findByRole('heading', { name: 'Purchase bills to create' })
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /import 1 purchase bill/i })).toBeInTheDocument()
  })

  it('sets aside a bill dated outside the file year until it is moved or discarded', async () => {
    const user = userEvent.setup()
    renderPage()
    const file = xlsxFile(
      [
        {
          name: 'Bills',
          rows: [
            BILL_HEADER,
            ['A-1', '05-04-2024', 'Sharma Traders', 'SSD 256GB', 1, 100, 18, ''],
            ['A-2', '02-04-2027', 'Sharma Traders', 'SSD 256GB', 1, 200, 18, '']
          ]
        }
      ],
      'synthetic-bills-2024-25.xlsx'
    )

    await user.upload(screen.getByLabelText('Choose an Excel file'), file)
    await screen.findByRole('heading', { name: 'Sheet and range' })
    expect(screen.getByLabelText('Financial year of this file')).toHaveValue('2024-25')

    await user.click(screen.getByRole('button', { name: /map columns/i }))
    await screen.findByRole('heading', { name: 'Match your columns' })
    await user.click(screen.getByRole('button', { name: /check rows/i }))

    expect(
      await screen.findByRole('heading', { name: 'Bills outside 2024-25' })
    ).toBeInTheDocument()
    expect(screen.getByText('Sharma Traders · 2027-04-02 · 2027-28')).toBeInTheDocument()

    expect(screen.getByRole('button', { name: 'Move to current books' })).toHaveAttribute(
      'aria-pressed',
      'false'
    )
    expect(screen.getByRole('button', { name: 'Discard' })).toHaveAttribute(
      'aria-pressed',
      'false'
    )
    expect(screen.getByRole('button', { name: /import 2 purchase bills/i })).toBeDisabled()

    await user.click(screen.getByRole('button', { name: 'Move to current books' }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /import 2 purchase bills/i })).toBeEnabled()
    )
    expect(screen.getByRole('button', { name: 'Move to current books' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )

    await user.click(screen.getByRole('button', { name: 'Discard' }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /import 1 purchase bill/i })).toBeEnabled()
    )
    expect(screen.getByRole('button', { name: 'Discard' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    expect(screen.getAllByText('A-2')).toHaveLength(1)

    await user.click(screen.getByRole('button', { name: /import 1 purchase bill/i }))
    await screen.findByRole('heading', { name: '1 purchase bill posted' }, { timeout: 10_000 })
    expect(
      screen.getByText(
        'Bills dated outside the file year: 0 moved into the current books, 1 discarded.'
      )
    ).toBeInTheDocument()
  })

  it('switches sheets and reports a free-text item as a warning, not an error', async () => {
    const user = userEvent.setup()
    renderPage()

    await user.click(screen.getByRole('button', { name: /sales invoices/i }))
    await user.click(screen.getByRole('button', { name: /try the sample/i }))
    await screen.findByRole('heading', { name: 'Sheet and range' })

    await user.click(screen.getByRole('tab', { name: /sales may/i }))
    expect(await screen.findByText(/9 data rows/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /map columns/i }))
    await screen.findByRole('heading', { name: 'Match your columns' })
    await user.click(screen.getByRole('button', { name: /check rows/i }))

    expect(
      await screen.findByRole('heading', { name: 'Sales invoices to create' })
    ).toBeInTheDocument()
    expect(screen.getByText('0 errors, 1 warning')).toBeInTheDocument()
    expect(screen.getByText(/1 item line does not match/i)).toBeInTheDocument()
    expect(screen.getByText('Installation Service')).toBeInTheDocument()

    const importButton = screen.getByRole('button', { name: /import 7 sales invoices/i })
    await waitFor(() => expect(importButton).toBeEnabled())
  })
})

describe('Excel importer onboarding', () => {
  it('derives the sales numbering from the imported invoice numbers', async () => {
    const user = userEvent.setup()
    const base = createDemoRuntime()
    const updates: UpdateNumberingInput[] = []
    const rows: NumberingRow[] = [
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
    const runtime: ImportRuntime = {
      ...base,
      source: 'app',
      listNumbering: async () => rows,
      updateNumbering: async (input) => {
        updates.push(input)
        return rows
      }
    }

    renderPage(runtime, '/import/excel?onboarding=1')
    await user.click(screen.getByRole('button', { name: /sales invoices/i }))
    await user.click(screen.getByRole('button', { name: /try the sample/i }))
    await screen.findByRole('heading', { name: 'Sheet and range' })
    await user.click(screen.getByRole('tab', { name: /sales may/i }))
    expect(await screen.findByText(/9 data rows/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /map columns/i }))
    await screen.findByRole('heading', { name: 'Match your columns' })
    await user.click(screen.getByRole('button', { name: /check rows/i }))
    await screen.findByRole('heading', { name: 'Sales invoices to create' })

    const importButton = screen.getByRole('button', { name: /import 7 sales invoices/i })
    await waitFor(() => expect(importButton).toBeEnabled())
    await user.click(importButton)

    await screen.findByRole('heading', { name: '7 sales invoices posted' }, { timeout: 10_000 })
    expect(updates).toHaveLength(1)
    expect(updates[0].requestId).toMatch(/^import-/)
    expect(updates[0].items.find((item) => item.voucherType === 'SALES')).toMatchObject({
      series: 'INV',
      prefix: 'INV-',
      suffix: '',
      padding: 3,
      startNumber: 208
    })
    expect(updates[0].items.find((item) => item.voucherType === 'PURCHASE')).toMatchObject({
      series: 'PUR',
      prefix: 'PUR/',
      startNumber: 1
    })
    expect(screen.getByRole('button', { name: /continue setup/i })).toBeInTheDocument()
  })
})

describe('Excel importer account groups', () => {
  it('writes a shuffled group tree parent first and assigns the ledger group', async () => {
    const user = userEvent.setup()
    const { runtime, created } = recordingRuntime()
    renderPage(runtime)
    const file = xlsxFile(
      [
        {
          name: 'Bills',
          rows: [
            BILL_HEADER,
            ['A-1', '05-04-2026', 'Sharma Traders', 'SSD 256GB', 1, 100, 18, 'Machinery']
          ]
        },
        {
          name: 'Groups',
          rows: [
            ['Group Name', 'Parent', 'Nature'],
            ['Plant', 'Fixed Assets', null],
            ['Machinery', 'Plant', null],
            ['Fixed Assets', null, 'ASSET']
          ]
        }
      ],
      'groups.xlsx'
    )

    await user.upload(screen.getByLabelText('Choose an Excel file'), file)
    await screen.findByRole('heading', { name: 'Sheet and range' })
    await user.click(screen.getByRole('button', { name: /map columns/i }))
    await screen.findByRole('heading', { name: 'Match your columns' })
    await user.click(screen.getByRole('button', { name: /check rows/i }))

    await screen.findByRole('heading', { name: 'Purchase bills to create' })
    expect(screen.getByText(/Group Machinery/)).toBeInTheDocument()

    const importButton = screen.getByRole('button', { name: /import 1 purchase bill/i })
    await waitFor(() => expect(importButton).toBeEnabled())
    await user.click(importButton)
    await screen.findByRole('heading', { name: '1 purchase bill posted' }, { timeout: 10_000 })

    expect(created.map((group) => group.name)).toEqual(['Fixed Assets', 'Plant', 'Machinery'])
    const [fixedAssets, plant, machinery] = created
    expect(fixedAssets.parentId).toBeNull()
    expect(plant.parentId).toBe(fixedAssets.id)
    expect(machinery.parentId).toBe(plant.id)
  })

  it('creates the sales party under the asset group the bill names', async () => {
    const user = userEvent.setup()
    const { runtime, created, parties } = recordingRuntime()
    renderPage(runtime)
    const file = xlsxFile(
      [
        {
          name: 'Bills',
          rows: [
            ['Invoice No', 'Date', 'Customer', 'Item', 'Qty', 'Rate', 'GST %', 'Group'],
            ['A-1', '05-04-2026', 'North Traders', 'SSD 256GB', 1, 100, 18, 'North Debtors']
          ]
        },
        {
          name: 'Groups',
          rows: [
            ['Group Name', 'Parent', 'Nature'],
            ['Current Assets', null, 'ASSET'],
            ['North Debtors', 'Current Assets', null]
          ]
        }
      ],
      'sales-groups.xlsx'
    )

    await user.click(screen.getByRole('button', { name: /sales invoices/i }))
    await user.upload(screen.getByLabelText('Choose an Excel file'), file)
    await screen.findByRole('heading', { name: 'Sheet and range' })
    await user.click(screen.getByRole('button', { name: /map columns/i }))
    await screen.findByRole('heading', { name: 'Match your columns' })
    await user.click(screen.getByRole('button', { name: /check rows/i }))
    await screen.findByRole('heading', { name: 'Sales invoices to create' })

    const importButton = screen.getByRole('button', { name: /import 1 sales invoice/i })
    await waitFor(() => expect(importButton).toBeEnabled())
    await user.click(importButton)
    await screen.findByRole('heading', { name: '1 sales invoice posted' }, { timeout: 10_000 })

    const north = created.find((group) => group.name === 'North Debtors')
    expect(north).toBeDefined()
    expect(parties).toEqual([{ name: 'North Traders', groupId: north?.id }])
  })

  it('reports a cycle as an issue row and imports the bills anyway', async () => {
    const user = userEvent.setup()
    const { runtime, created } = recordingRuntime()
    renderPage(runtime)
    const file = xlsxFile(
      [
        {
          name: 'Bills',
          rows: [
            BILL_HEADER,
            ['A-1', '05-04-2026', 'Sharma Traders', 'SSD 256GB', 1, 100, 18, 'Good']
          ]
        },
        {
          name: 'Groups',
          rows: [
            ['Group Name', 'Parent', 'Nature'],
            ['Loop A', 'Loop B', null],
            ['Loop B', 'Loop A', null],
            ['Good', null, 'ASSET']
          ]
        }
      ],
      'cycle.xlsx'
    )

    await user.upload(screen.getByLabelText('Choose an Excel file'), file)
    await screen.findByRole('heading', { name: 'Sheet and range' })
    await user.click(screen.getByRole('button', { name: /map columns/i }))
    await screen.findByRole('heading', { name: 'Match your columns' })
    await user.click(screen.getByRole('button', { name: /check rows/i }))

    await screen.findByRole('heading', { name: 'Purchase bills to create' })
    expect(screen.getByText(/"Loop A" sits inside a loop/i)).toBeInTheDocument()
    expect(
      screen.getByText(/2 skipped because the sheet cannot make a valid tree/i)
    ).toBeInTheDocument()

    const importButton = screen.getByRole('button', { name: /import 1 purchase bill/i })
    await waitFor(() => expect(importButton).toBeEnabled())
    await user.click(importButton)
    expect(
      await screen.findByRole('heading', { name: '1 purchase bill posted' }, { timeout: 10_000 })
    ).toBeInTheDocument()
    expect(created.map((group) => group.name)).toEqual(['Good'])
  })
})
