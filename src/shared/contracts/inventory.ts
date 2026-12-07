import type { InventoryMode } from './identity'

/** One audited change of the company's stock policy. */
export interface InventoryTransition {
  id: number
  effectiveDate: string
  fromMode: InventoryMode
  toMode: InventoryMode
  /** FREEZE keeps the Inventory balance, RECLASSIFY moves it to COGS. */
  stockTreatment: 'FREEZE' | 'RECLASSIFY' | 'OPENING'
  stockValueMinor: number
  adjustmentVoucherId: number | null
  reason: string | null
  createdAt: string
}

export interface InventoryStatus {
  mode: InventoryMode
  changedAt: string | null
  /** Ledger balance of the Inventory account. */
  stockValueMinor: number
  lastTransition: InventoryTransition | null
}

export interface OpeningStockLine {
  itemId: number
  qtyE4: number
  rateMinor: number
}

export interface InventoryTransitionInput {
  mode: InventoryMode
  effectiveDate: string
  treatment?: 'FREEZE' | 'RECLASSIFY'
  openingStock?: OpeningStockLine[]
  /** An explicit zero count, so an empty opt-in is never silent. */
  confirmZeroStock?: boolean
  reason?: string
}
