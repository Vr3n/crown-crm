/**
 * The single source of truth for IPC channel names. Imported by the main
 * process, the preload bridge and the renderer. Never hard-code a channel.
 */
export const IPC_CHANNELS = {
  // Identity and company
  IDENTITY_SETUP: 'identity:setup',
  IDENTITY_LOGIN: 'identity:login',
  IDENTITY_SESSION: 'identity:session',
  IDENTITY_STATUS: 'identity:status',
  IDENTITY_CREATE_STAFF: 'identity:createStaff',
  IDENTITY_CHECK_COMPANY_EXISTS: 'identity:checkCompanyExists',
  IDENTITY_LOGOUT: 'identity:logout',
  IDENTITY_COMPANY: 'identity:company',
  IDENTITY_COMPANY_BY_ID: 'identity:companyById',
  IDENTITY_STAFF: 'identity:staff',
  IDENTITY_ROLES: 'identity:roles',
  IDENTITY_PERMISSIONS: 'identity:permissions',
  IDENTITY_UPDATE_STAFF: 'identity:updateStaff',
  IDENTITY_RESET_STAFF_PASSWORD: 'identity:resetStaffPassword',
  IDENTITY_ROLE_CREATE: 'identity:roleCreate',
  IDENTITY_ROLE_UPDATE: 'identity:roleUpdate',
  IDENTITY_ROLE_DELETE: 'identity:roleDelete',
  IDENTITY_UPDATE_COMPANY: 'identity:updateCompany',

  // Masters
  PARTIES_LIST: 'parties:list',
  PARTIES_GET: 'parties:get',
  PARTIES_CREATE: 'parties:create',
  PARTIES_UPDATE: 'parties:update',
  PARTIES_DEACTIVATE: 'parties:deactivate',

  ITEMS_LIST: 'items:list',
  ITEMS_GET: 'items:get',
  ITEMS_CREATE: 'items:create',
  ITEMS_UPDATE: 'items:update',
  ITEMS_DEACTIVATE: 'items:deactivate',

  STOCK_GROUPS_LIST: 'stockGroups:list',
  STOCK_GROUPS_CREATE: 'stockGroups:create',
  STOCK_GROUPS_UPDATE: 'stockGroups:update',
  STOCK_GROUPS_DELETE: 'stockGroups:delete',
  STOCK_GROUPS_USAGE: 'stockGroups:usage',

  ACCOUNTS_LIST: 'accounts:list',
  ACCOUNTS_GROUPS: 'accounts:groups',
  ACCOUNTS_GROUP_CREATE: 'accounts:groupCreate',
  ACCOUNTS_GROUP_UPDATE: 'accounts:groupUpdate',
  ACCOUNTS_GROUP_DELETE: 'accounts:groupDelete',
  ACCOUNTS_GROUP_USAGE: 'accounts:groupUsage',
  ACCOUNTS_CREATE: 'accounts:create',
  ACCOUNTS_DEACTIVATE: 'accounts:deactivate',
  UNITS_LIST: 'units:list',
  UNITS_CREATE: 'units:create',
  UNITS_UPDATE: 'units:update',
  UNITS_DEACTIVATE: 'units:deactivate',
  TAX_RATES_LIST: 'taxRates:list',
  TAX_RATES_CREATE: 'taxRates:create',
  TAX_RATES_REVISE: 'taxRates:revise',
  TAX_RATES_RETIRE: 'taxRates:retire',
  GODOWNS_LIST: 'godowns:list',

  // Vouchers
  VOUCHERS_POST: 'vouchers:post',
  VOUCHERS_UPDATE: 'vouchers:update',
  VOUCHERS_GET: 'vouchers:get',
  VOUCHERS_LIST: 'vouchers:list',
  VOUCHERS_CANCEL: 'vouchers:cancel',
  VOUCHERS_OUTSTANDING: 'vouchers:outstanding',
  VOUCHERS_POST_OPENING: 'vouchers:postOpening',
  VOUCHERS_INVOICE: 'vouchers:invoice',

  // GST filing periods
  FILING_QUEUE: 'filing:queue',
  FILING_MARK_FILED: 'filing:markFiled',
  FILING_UNMARK_FILED: 'filing:unmarkFiled',

  // Optional inventory
  INVENTORY_STATUS: 'inventory:status',
  INVENTORY_TRANSITION: 'inventory:transition',

  // Global search
  SEARCH_QUERY: 'search:query',

  // Dashboard
  DASHBOARD_SUMMARY: 'dashboard:summary',

  // Page summaries
  PARTIES_SUMMARY: 'parties:summary',
  ITEMS_SUMMARY: 'items:summary',
  VOUCHERS_SUMMARY: 'vouchers:summary',

  // Export
  EXPORT_PDF: 'export:pdf',
  EXPORT_XLSX: 'export:xlsx',
  EXPORT_CSV: 'export:csv',
  INVOICE_EXPORT_PDF: 'invoice:exportPdf',

  // Voucher numbering and first run
  NUMBERING_LIST: 'numbering:list',
  NUMBERING_UPDATE: 'numbering:update',

  // Reports
  REPORTS_TRIAL_BALANCE: 'reports:trialBalance',
  REPORTS_PROFIT_LOSS: 'reports:profitLoss',
  REPORTS_BALANCE_SHEET: 'reports:balanceSheet',
  REPORTS_RECEIVABLES: 'reports:receivables',
  REPORTS_PAYABLES: 'reports:payables',
  REPORTS_AGEING: 'reports:ageing',
  REPORTS_STATEMENT: 'reports:statement',
  REPORTS_REGISTER: 'reports:register',
  REPORTS_STOCK: 'reports:stock',
  REPORTS_STOCK_MOVEMENTS: 'reports:stock-movements',
  REPORTS_STOCK_FLOW: 'reports:stock-flow',
  // Licensing
  LICENSE_STATUS: 'license:status',

  // Backup
  BACKUP_CREATE: 'backup:create',
  BACKUP_LIST: 'backup:list',
  BACKUP_DESTINATIONS: 'backup:destinations',
  BACKUP_ADD_DESTINATION: 'backup:addDestination',
  BACKUP_REMOVE_DESTINATION: 'backup:removeDestination',
  BACKUP_REVEAL: 'backup:reveal'
} as const

export type IpcChannel = (typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS]
