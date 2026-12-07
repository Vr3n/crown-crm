import { invoke } from '@tauri-apps/api/core'
import { logger } from '../lib/logger'
import { beginCall, endCall } from '../debug/hooks'
import { IPC_CHANNELS } from '../../../shared/contracts/ipc.channels'
import type {
  AuthStatus,
  CompanyExistenceInput,
  CompanyProfile,
  CreateStaffMemberInput,
  CreatedStaffMember,
  LoginInput,
  SessionContext,
  SetupCompanyInput,
  UpdateCompanyInput
} from '../../../shared/contracts/identity'
import type { DashboardSummary } from '../../../shared/contracts/dashboard'
import type {
  InventoryStatus,
  InventoryTransitionInput
} from '../../../shared/contracts/inventory'
import type { NumberingRow, UpdateNumberingInput } from '../../../shared/contracts/numbering'
import type { ItemSummary, PartySummary, VoucherSummary } from '../../../shared/contracts/summaries'
import type { VoucherType } from '../../../shared/contracts/vouchers'
import type { LicenseStatus } from '../../../shared/contracts/license'
import type {
  CreateRoleInput,
  PermissionOutput,
  ResetStaffPasswordInput,
  RoleOutput,
  StaffMemberOutput,
  UpdateRoleInput,
  UpdateStaffInput
} from '../../../shared/contracts/access'
import type {
  AccountGroupRow,
  AccountGroupUsage,
  AccountRow,
  CreateAccountGroupInput,
  CreateAccountInput,
  CreateItemInput,
  CreatePartyInput,
  CreateTaxRateInput,
  CreateUnitInput,
  ItemRow,
  PartyListInput,
  PartyRow,
  RetireTaxRateInput,
  ReviseTaxRateInput,
  StockGroupRow,
  StockGroupUsage,
  CreateStockGroupInput,
  UpdateStockGroupInput,
  TaxRateListInput,
  TaxRateRow,
  UnitListInput,
  UnitRow,
  UpdateAccountGroupInput,
  UpdateItemInput,
  UpdatePartyInput,
  UpdateUnitInput
} from '../../../shared/contracts/masters'
import type {
  FilingMarkInput,
  FilingPeriod,
  ListVouchersInput,
  OutstandingBill,
  OutstandingInput,
  PostVoucherInput,
  UpdateVoucherInput,
  VoucherDetail,
  VoucherListRow
} from '../../../shared/contracts/vouchers'
import type { IpcResult } from '../../../shared/contracts/errors'
import type { ExportCsvInput, ExportResult, ExportTableInput } from '../../../shared/contracts/export'
import type { InvoiceDocument } from '../../../shared/contracts/invoice'
import type { BackupDestinations, BackupFile, BackupPathInput } from '../../../shared/contracts/backup'
import type { SearchInput, SearchOutput } from '../../../shared/contracts/search'
import type {
  AgeingRow,
  BalanceSheetReport,
  ProfitLossReport,
  ReceivableRow,
  RegisterRow,
  StatementRow,
  StockFlowRow,
  StockMovementRow,
  StockRow,
  TrialBalanceRow
} from '../../../shared/contracts/reports'

/**
 * Unwraps the Rust envelope. A failure is re-thrown as an Error with a stable
 * `code` so the renderer branches on the code, never on the message.
 *
 * Every call goes through the single `rpc` Tauri command; `args` is the same
 * positional argument list the Electron preload passed to `ipcRenderer.invoke`.
 */
async function call<T>(channel: string, ...args: unknown[]): Promise<T> {
  const traceId = logger.trace('api', 'request', { channel })
  // A no-op in release builds: `beginCall` returns null unless the debugger
  // installed a sink, so nothing is copied, measured or serialised.
  const span = beginCall(channel, args, traceId)
  const started = Date.now()
  let result: IpcResult<T>
  try {
    result = (await invoke('rpc', {
      channel,
      args,
      traceId,
      parentSpanId: span?.id ?? null
    })) as IpcResult<T>
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    endCall(span, null, { message })
    logger.end(
      traceId,
      'error',
      'api',
      'transport.error',
      { channel, durationMs: Date.now() - started },
      { message }
    )
    throw error
  }

  if (result.ok) {
    endCall(span, result.data, null)
    logger.end(traceId, 'info', 'api', 'response', {
      channel,
      durationMs: Date.now() - started
    })
    return result.data
  }

  const error = new Error(result.error.message) as Error & { code?: string }
  error.code = result.error.code
  endCall(span, null, { code: result.error.code, message: result.error.message })
  logger.end(
    traceId,
    'error',
    'api',
    'error',
    { channel, durationMs: Date.now() - started },
    { code: result.error.code, message: result.error.message }
  )
  throw error
}
const api = {
  identity: {
    status: (): Promise<AuthStatus> => call(IPC_CHANNELS.IDENTITY_STATUS),
    setup: (input: SetupCompanyInput): Promise<SessionContext> =>
      call(IPC_CHANNELS.IDENTITY_SETUP, input),
    login: (input: LoginInput): Promise<SessionContext> => call(IPC_CHANNELS.IDENTITY_LOGIN, input),
    session: (): Promise<SessionContext | null> => call(IPC_CHANNELS.IDENTITY_SESSION),
    logout: (): Promise<void> => call(IPC_CHANNELS.IDENTITY_LOGOUT),
    createStaff: (input: CreateStaffMemberInput): Promise<CreatedStaffMember> =>
      call(IPC_CHANNELS.IDENTITY_CREATE_STAFF, input),
    checkCompanyExists: (input: CompanyExistenceInput): Promise<boolean> =>
      call(IPC_CHANNELS.IDENTITY_CHECK_COMPANY_EXISTS, input),
    company: (): Promise<CompanyProfile | null> => call(IPC_CHANNELS.IDENTITY_COMPANY),
    updateCompany: (input: UpdateCompanyInput): Promise<CompanyProfile> =>
      call(IPC_CHANNELS.IDENTITY_UPDATE_COMPANY, input),
    staff: (): Promise<StaffMemberOutput[]> => call(IPC_CHANNELS.IDENTITY_STAFF),
    roles: (): Promise<RoleOutput[]> => call(IPC_CHANNELS.IDENTITY_ROLES),
    permissions: (): Promise<PermissionOutput[]> => call(IPC_CHANNELS.IDENTITY_PERMISSIONS),
    updateStaff: (input: UpdateStaffInput): Promise<StaffMemberOutput> =>
      call(IPC_CHANNELS.IDENTITY_UPDATE_STAFF, input),
    resetStaffPassword: (input: ResetStaffPasswordInput): Promise<void> =>
      call(IPC_CHANNELS.IDENTITY_RESET_STAFF_PASSWORD, input),
    createRole: (input: CreateRoleInput): Promise<RoleOutput> =>
      call(IPC_CHANNELS.IDENTITY_ROLE_CREATE, input),
    updateRole: (input: UpdateRoleInput): Promise<RoleOutput> =>
      call(IPC_CHANNELS.IDENTITY_ROLE_UPDATE, input),
    deleteRole: (id: number): Promise<boolean> => call(IPC_CHANNELS.IDENTITY_ROLE_DELETE, { id })
  },

  inventory: {
    status: (): Promise<InventoryStatus> => call(IPC_CHANNELS.INVENTORY_STATUS),
    transition: (input: InventoryTransitionInput): Promise<InventoryStatus> =>
      call(IPC_CHANNELS.INVENTORY_TRANSITION, input)
  },

  parties: {
    list: (input: PartyListInput): Promise<PartyRow[]> => call(IPC_CHANNELS.PARTIES_LIST, input),
    get: (id: number): Promise<PartyRow> => call(IPC_CHANNELS.PARTIES_GET, { id }),
    create: (input: CreatePartyInput): Promise<PartyRow> =>
      call(IPC_CHANNELS.PARTIES_CREATE, input),
    update: (input: UpdatePartyInput): Promise<PartyRow> =>
      call(IPC_CHANNELS.PARTIES_UPDATE, input),
    deactivate: (id: number): Promise<void> => call(IPC_CHANNELS.PARTIES_DEACTIVATE, { id })
  },

  items: {
    list: (query?: string, includeInactive = false): Promise<ItemRow[]> =>
      call(IPC_CHANNELS.ITEMS_LIST, { query, includeInactive }),
    get: (id: number): Promise<ItemRow> => call(IPC_CHANNELS.ITEMS_GET, { id }),
    create: (input: CreateItemInput): Promise<ItemRow> => call(IPC_CHANNELS.ITEMS_CREATE, input),
    update: (input: UpdateItemInput): Promise<ItemRow> => call(IPC_CHANNELS.ITEMS_UPDATE, input),
    deactivate: (id: number): Promise<void> => call(IPC_CHANNELS.ITEMS_DEACTIVATE, { id })
  },

  stockGroups: {
    list: (): Promise<StockGroupRow[]> => call(IPC_CHANNELS.STOCK_GROUPS_LIST),
    create: (input: CreateStockGroupInput): Promise<StockGroupRow> =>
      call(IPC_CHANNELS.STOCK_GROUPS_CREATE, input),
    update: (input: UpdateStockGroupInput): Promise<StockGroupRow> =>
      call(IPC_CHANNELS.STOCK_GROUPS_UPDATE, input),
    delete: (id: number): Promise<void> => call(IPC_CHANNELS.STOCK_GROUPS_DELETE, { id }),
    usage: (id: number): Promise<StockGroupUsage> =>
      call(IPC_CHANNELS.STOCK_GROUPS_USAGE, { id })
  },

  accounts: {
    list: (includeInactive = false): Promise<AccountRow[]> =>
      call(IPC_CHANNELS.ACCOUNTS_LIST, { includeInactive }),
    groups: (): Promise<AccountGroupRow[]> => call(IPC_CHANNELS.ACCOUNTS_GROUPS),
    groupCreate: (input: CreateAccountGroupInput): Promise<AccountGroupRow> =>
      call(IPC_CHANNELS.ACCOUNTS_GROUP_CREATE, input),
    groupUpdate: (input: UpdateAccountGroupInput): Promise<AccountGroupRow> =>
      call(IPC_CHANNELS.ACCOUNTS_GROUP_UPDATE, input),
    groupDelete: (id: number): Promise<void> =>
      call(IPC_CHANNELS.ACCOUNTS_GROUP_DELETE, { id }),
    groupUsage: (id: number): Promise<AccountGroupUsage> =>
      call(IPC_CHANNELS.ACCOUNTS_GROUP_USAGE, { id }),
    create: (input: CreateAccountInput): Promise<AccountRow> =>
      call(IPC_CHANNELS.ACCOUNTS_CREATE, input),
    deactivate: (id: number): Promise<void> => call(IPC_CHANNELS.ACCOUNTS_DEACTIVATE, { id })
  },

  units: {
    list: (input: UnitListInput): Promise<UnitRow[]> => call(IPC_CHANNELS.UNITS_LIST, input),
    create: (input: CreateUnitInput): Promise<UnitRow> => call(IPC_CHANNELS.UNITS_CREATE, input),
    update: (input: UpdateUnitInput): Promise<UnitRow> => call(IPC_CHANNELS.UNITS_UPDATE, input),
    deactivate: (id: number): Promise<UnitRow> => call(IPC_CHANNELS.UNITS_DEACTIVATE, { id })
  },

  taxRates: {
    list: (input: TaxRateListInput): Promise<TaxRateRow[]> =>
      call(IPC_CHANNELS.TAX_RATES_LIST, input),
    create: (input: CreateTaxRateInput): Promise<TaxRateRow> =>
      call(IPC_CHANNELS.TAX_RATES_CREATE, input),
    revise: (input: ReviseTaxRateInput): Promise<TaxRateRow> =>
      call(IPC_CHANNELS.TAX_RATES_REVISE, input),
    retire: (input: RetireTaxRateInput): Promise<TaxRateRow> =>
      call(IPC_CHANNELS.TAX_RATES_RETIRE, input)
  },

  godowns: {
    list: (): Promise<{ id: number; name: string }[]> => call(IPC_CHANNELS.GODOWNS_LIST)
  },

  vouchers: {
    post: (input: PostVoucherInput): Promise<{ id: number; number: string }> =>
      call(IPC_CHANNELS.VOUCHERS_POST, input),
    update: (input: UpdateVoucherInput): Promise<{ id: number; number: string }> =>
      call(IPC_CHANNELS.VOUCHERS_UPDATE, input),
    get: (id: number): Promise<VoucherDetail> => call(IPC_CHANNELS.VOUCHERS_GET, { id }),
    list: (input: ListVouchersInput): Promise<VoucherListRow[]> =>
      call(IPC_CHANNELS.VOUCHERS_LIST, input),
    cancel: (id: number, reason: string): Promise<void> =>
      call(IPC_CHANNELS.VOUCHERS_CANCEL, { id, reason }),
    outstanding: (input: OutstandingInput): Promise<OutstandingBill[]> =>
      call(IPC_CHANNELS.VOUCHERS_OUTSTANDING, input),
    postOpening: (date: string): Promise<{ id: number; number: string }> =>
      call(IPC_CHANNELS.VOUCHERS_POST_OPENING, { date })
  },

  invoice: {
    document: (id: number): Promise<InvoiceDocument> => call(IPC_CHANNELS.VOUCHERS_INVOICE, { id }),
    exportPdf: (id: number): Promise<ExportResult> => call(IPC_CHANNELS.INVOICE_EXPORT_PDF, { id })
  },

  filing: {
    queue: (limit?: number): Promise<FilingPeriod[]> =>
      call(IPC_CHANNELS.FILING_QUEUE, { limit }),
    markFiled: (input: FilingMarkInput): Promise<{ period: FilingPeriod }> =>
      call(IPC_CHANNELS.FILING_MARK_FILED, input),
    unmarkFiled: (input: FilingMarkInput): Promise<{ period: FilingPeriod }> =>
      call(IPC_CHANNELS.FILING_UNMARK_FILED, input)
  },

  dashboard: {
    summary: (): Promise<DashboardSummary> => call(IPC_CHANNELS.DASHBOARD_SUMMARY)
  },

  search: {
    query: (input: SearchInput): Promise<SearchOutput> => call(IPC_CHANNELS.SEARCH_QUERY, input)
  },

  summaries: {
    parties: (): Promise<PartySummary> => call(IPC_CHANNELS.PARTIES_SUMMARY),
    items: (): Promise<ItemSummary> => call(IPC_CHANNELS.ITEMS_SUMMARY),
    vouchers: (input: { type?: VoucherType; from: string; to: string }): Promise<VoucherSummary> =>
      call(IPC_CHANNELS.VOUCHERS_SUMMARY, input)
  },

  numbering: {
    list: (): Promise<NumberingRow[]> => call(IPC_CHANNELS.NUMBERING_LIST),
    update: (input: UpdateNumberingInput): Promise<NumberingRow[]> =>
      call(IPC_CHANNELS.NUMBERING_UPDATE, input)
  },

  reports: {
    trialBalance: (): Promise<TrialBalanceRow[]> => call(IPC_CHANNELS.REPORTS_TRIAL_BALANCE),
    profitLoss: (from: string, to: string): Promise<ProfitLossReport> =>
      call(IPC_CHANNELS.REPORTS_PROFIT_LOSS, { from, to }),
    balanceSheet: (from: string, to: string): Promise<BalanceSheetReport> =>
      call(IPC_CHANNELS.REPORTS_BALANCE_SHEET, { from, to }),
    receivables: (asOf: string, basis: 'BILL_DATE' | 'DUE_DATE'): Promise<ReceivableRow[]> =>
      call(IPC_CHANNELS.REPORTS_RECEIVABLES, { asOf, basis }),
    payables: (asOf: string, basis: 'BILL_DATE' | 'DUE_DATE'): Promise<ReceivableRow[]> =>
      call(IPC_CHANNELS.REPORTS_PAYABLES, { asOf, basis }),
    ageing: (asOf: string, basis: 'BILL_DATE' | 'DUE_DATE'): Promise<AgeingRow[]> =>
      call(IPC_CHANNELS.REPORTS_AGEING, { asOf, basis }),
    statement: (partyId: number, from: string, to: string): Promise<StatementRow[]> =>
      call(IPC_CHANNELS.REPORTS_STATEMENT, { partyId, from, to }),
    register: (type: 'SALES' | 'PURCHASE', from: string, to: string): Promise<RegisterRow[]> =>
      call(IPC_CHANNELS.REPORTS_REGISTER, { type, from, to }),
    stock: (): Promise<StockRow[]> => call(IPC_CHANNELS.REPORTS_STOCK),
    stockMovements: (itemId: number, from: string, to: string): Promise<StockMovementRow[]> =>
      call(IPC_CHANNELS.REPORTS_STOCK_MOVEMENTS, { itemId, from, to }),
    stockFlow: (from: string, to: string): Promise<StockFlowRow[]> =>
      call(IPC_CHANNELS.REPORTS_STOCK_FLOW, { from, to })
  },
  license: {
    status: (): Promise<LicenseStatus> => call(IPC_CHANNELS.LICENSE_STATUS)
  },

  backup: {
    create: (): Promise<BackupFile> => call(IPC_CHANNELS.BACKUP_CREATE),
    list: (): Promise<BackupFile[]> => call(IPC_CHANNELS.BACKUP_LIST),
    destinations: (): Promise<BackupDestinations> => call(IPC_CHANNELS.BACKUP_DESTINATIONS),
    addDestination: (): Promise<BackupDestinations | null> =>
      call(IPC_CHANNELS.BACKUP_ADD_DESTINATION),
    removeDestination: (input: BackupPathInput): Promise<BackupDestinations> =>
      call(IPC_CHANNELS.BACKUP_REMOVE_DESTINATION, input),
    revealFolder: (input: BackupPathInput): Promise<void> => call(IPC_CHANNELS.BACKUP_REVEAL, input)
  },

  /**
   * A Tauri webview cannot write a PDF of itself, so this opens the native
   * print dialog where "Save as PDF" produces the same document the on-screen
   * print stylesheet describes.
   */
  exportPdf: (filename: string): Promise<{ saved: boolean; filePath?: string; printed?: boolean }> =>
    call(IPC_CHANNELS.EXPORT_PDF, { filename }),
  exportXlsx: (input: ExportTableInput): Promise<ExportResult> =>
    call(IPC_CHANNELS.EXPORT_XLSX, input),
  exportCsv: (input: ExportCsvInput): Promise<ExportResult> => call(IPC_CHANNELS.EXPORT_CSV, input)
}

export type Api = typeof api

export { api }

