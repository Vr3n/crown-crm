import { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { useForm, useStore } from '@tanstack/react-form'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, Boxes, CircleSlash, Package, Plus, Search } from 'lucide-react'
import { toast } from 'sonner'
import { z } from 'zod'
import { PageHeader } from '@/components/page-header'
import { EmptyState } from '@/components/empty-state'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { KpiCard } from '@/components/ui/kpi-card'
import { StatusPill } from '@/components/ui/status-pill'
import { ChartCard } from '@/components/ui/chart-card'
import { RankedBarsChart } from '@/components/charts/list-charts'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Field, FormLegend } from '@/components/ui/field'
import type { FieldHelpContent } from '@/components/ui/field-help'
import { focusFirstError, FormTextField, type Filter, type FormFieldApi } from '@/components/ui/form-field'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { FIELD_HELP } from '@/lib/form-help'
import { formatMinor, formatRate, minorToMajor } from '@/lib/money'
import { cn } from '@/lib/utils'
import {
  grossFromExclusive,
  splitInclusivePrice,
  type PriceSplit
} from '../../../../../shared/price'
import { useDebouncedValue } from '@/lib/use-debounced-value'
import {
  ANALYSIS_WINDOWS,
  REORDER_LABELS,
  REORDER_TONES,
  analyseItems,
  deadStock,
  windowStart,
  type AnalysisWindow,
  type ItemAnalysis
} from '@/lib/item-analysis'
import { errorMessage } from '../../../../../shared/contracts/errors'
import type { CreateItemInput, ItemRow } from '../../../../../shared/contracts/masters'

const TH =
  'h-8 whitespace-nowrap border-b border-border bg-muted/60 px-3 text-left text-[0.6875rem] font-semibold uppercase tracking-[0.12em] text-muted-foreground'
const TD = 'h-9 border-b border-border px-3 align-middle'
const TAG = 'rounded-none px-1.5 py-0 text-[0.6875rem] uppercase tracking-[0.08em]'

/**
 * Purchase and sale prices carry their own tint so the two sides of the item
 * stay distinct at a glance. The label, input and breakup share one hue.
 */
const PURCHASE_TONE = {
  panel: 'border-sky-200 bg-sky-50/70 dark:border-sky-900/70 dark:bg-sky-950/25',
  label: '[&_label]:text-sky-900 dark:[&_label]:text-sky-200',
  input:
    '[&_input]:border-sky-300 [&_input]:bg-sky-50 [&_input]:focus-visible:border-sky-500 [&_input]:focus-visible:ring-sky-200/70 dark:[&_input]:border-sky-800 dark:[&_input]:bg-sky-950/40 dark:[&_input]:focus-visible:ring-sky-900/60',
  breakup:
    'border-sky-200 bg-sky-100/70 text-sky-900 dark:border-sky-900 dark:bg-sky-950/50 dark:text-sky-200'
}

const SALE_TONE = {
  panel: 'border-violet-200 bg-violet-50/70 dark:border-violet-900/70 dark:bg-violet-950/25',
  label: '[&_label]:text-violet-900 dark:[&_label]:text-violet-200',
  input:
    '[&_input]:border-violet-300 [&_input]:bg-violet-50 [&_input]:focus-visible:border-violet-500 [&_input]:focus-visible:ring-violet-200/70 dark:[&_input]:border-violet-800 dark:[&_input]:bg-violet-950/40 dark:[&_input]:focus-visible:ring-violet-900/60',
  breakup:
    'border-violet-200 bg-violet-100/70 text-violet-900 dark:border-violet-900 dark:bg-violet-950/50 dark:text-violet-200'
}

interface ItemPayload extends Omit<CreateItemInput, 'reorderLevelE4'> {
  reorderLevelE4?: number
}

interface ItemSave {
  id?: number
  payload: ItemPayload
  reorderLevelE4?: number
}

interface ItemForm {
  name: string
  sku: string
  hsnSac: string
  uomId: string
  /** Stock group id as a select value. "0" means the item has no group. */
  stockGroupId: string
  /** Percent as typed, e.g. "18" or "18.5". Stored as basis points on save. */
  gstRate: string
  /** Percent as typed. Zero when the item carries no cess. */
  cessRate: string
  salePrice: string
  purchasePrice: string
  salePriceIncludesTax: boolean
  openingQty: string
  openingRate: string
  reorderLevel: string
  isService: boolean
  tracksInventory: boolean
}

type ItemTextKey = Exclude<
  keyof ItemForm,
  'isService' | 'tracksInventory' | 'uomId' | 'stockGroupId' | 'salePriceIncludesTax'
>

const blankForm = (): ItemForm => ({
  name: '',
  sku: '',
  hsnSac: '',
  uomId: '0',
  stockGroupId: '0',
  gstRate: '0',
  cessRate: '0',
  salePrice: '0',
  purchasePrice: '0',
  salePriceIncludesTax: true,
  openingQty: '0',
  openingRate: '0',
  reorderLevel: '0',
  isService: false,
  tracksInventory: true
})

const toForm = (item: ItemRow): ItemForm => ({
  name: item.name,
  sku: item.sku ?? '',
  hsnSac: item.hsnSac ?? '',
  uomId: String(item.uomId ?? 0),
  stockGroupId: String(item.stockGroupId ?? 0),
  gstRate: rateText(item.gstRateBps),
  cessRate: rateText(item.cessRateBps),
  salePrice: minorToMajor(item.salePriceMinor, 'INR'),
  purchasePrice: minorToMajor(item.purchasePriceMinor, 'INR'),
  salePriceIncludesTax: item.salePriceIncludesTax,
  openingQty: qtyText(item.openingQtyE4),
  openingRate: minorToMajor(item.openingRateMinor, 'INR'),
  // The list row does not expose the reorder level; blank means keep it.
  reorderLevel: '',
  isService: item.isService,
  tracksInventory: item.tracksInventory ?? !item.isService
})

/** Rupees typed by the user to integer paise. Blank or invalid counts as zero. */
function toMinor(value: string): number {
  const cleaned = value.replace(/[₹,\s]/g, '')
  if (!cleaned || cleaned === '.' || cleaned === '-') return 0
  const parsed = Number(cleaned)
  return Number.isFinite(parsed) ? Math.round(parsed * 100) : 0
}

/** Up to four decimal places to the stored quantity scale (1 qty = 10,000). */
function toE4(value: string): number {
  const cleaned = value.replace(/[,\s]/g, '')
  if (!cleaned || cleaned === '.') return 0
  const parsed = Number(cleaned)
  return Number.isFinite(parsed) ? Math.round(parsed * 10000) : 0
}

function quantity(e4: number): string {
  return new Intl.NumberFormat('en-IN', { maximumFractionDigits: 4 }).format(e4 / 10000)
}

/** Stored basis points to the percent string the field holds, e.g. 1850 → "18.5". */
function rateText(bps: number): string {
  return String(bps / 100)
}

/** Percent typed by the user to integer basis points. Blank counts as zero. */
function toBps(value: string): number {
  const cleaned = value.replace(/[,\s%]/g, '')
  if (!cleaned || cleaned === '.') return 0
  const parsed = Number(cleaned)
  return Number.isFinite(parsed) ? Math.round(parsed * 100) : 0
}

/** Stored quantity to a compact decimal string, at most four places. */
function qtyText(e4: number): string {
  return (e4 / 10000).toFixed(4).replace(/\.?0+$/, '') || '0'
}

/** The gross and taxable view of one side of an item's price. */
function itemPriceSplit(item: ItemRow, side: 'sale' | 'purchase'): PriceSplit {
  const priceMinor = side === 'sale' ? item.salePriceMinor : item.purchasePriceMinor
  const includesTax = side === 'sale' ? item.salePriceIncludesTax : item.purchasePriceIncludesTax
  return includesTax
    ? splitInclusivePrice(priceMinor, item.gstRateBps, item.cessRateBps)
    : grossFromExclusive(priceMinor, item.gstRateBps, item.cessRateBps)
}

function coverText(days: number): string {
  return `${Number.isInteger(days) ? days : days.toFixed(1)}d`
}

type ItemSort = 'NAME' | 'MARGIN' | 'CONTRIBUTION' | 'LAST_SOLD'

function sortAnalyses(a: ItemAnalysis, b: ItemAnalysis, sort: ItemSort): number {
  if (sort === 'MARGIN') {
    if (a.marginPercent === null && b.marginPercent === null) return 0
    if (a.marginPercent === null) return 1
    if (b.marginPercent === null) return -1
    return b.marginPercent - a.marginPercent
  }
  if (sort === 'CONTRIBUTION') return b.contributionMinor - a.contributionMinor
  if (sort === 'LAST_SOLD') {
    return (b.lastOutwardDate ?? '').localeCompare(a.lastOutwardDate ?? '')
  }
  return a.item.name.localeCompare(b.item.name)
}

/** The backend stores basis points and caps both rates at 5000 bps. */
const MAX_RATE_PERCENT = 50

/** A percent typed as text, up to two decimals. Blank counts as zero. */
const ratePercentSchema = z.string().refine((value) => {
  const cleaned = value.replace(/[,\s%]/g, '')
  if (!cleaned) return true
  if (!/^\d+(\.\d{0,2})?$/.test(cleaned)) return false
  const parsed = Number(cleaned)
  return parsed >= 0 && parsed <= MAX_RATE_PERCENT
}, 'Use a rate from 0 to 50 with up to 2 decimals')

const itemFormSchema = z.object({
  name: z.string().trim().min(2, 'Item name is required'),
  sku: z.string(),
  hsnSac: z.string(),
  uomId: z.string(),
  stockGroupId: z.string(),
  gstRate: ratePercentSchema,
  cessRate: ratePercentSchema,
  salePrice: z.string().refine((value) => toMinor(value) >= 0, 'Cannot be negative'),
  purchasePrice: z.string().refine((value) => toMinor(value) >= 0, 'Cannot be negative'),
  salePriceIncludesTax: z.boolean(),
  openingQty: z.string().refine((value) => toE4(value) >= 0, 'Cannot be negative'),
  openingRate: z.string().refine((value) => toMinor(value) >= 0, 'Cannot be negative'),
  reorderLevel: z.string().refine((value) => toE4(value) >= 0, 'Cannot be negative'),
  isService: z.boolean(),
  tracksInventory: z.boolean()
})

/** Field-level rule reused for live blur/change validation. */
function itemFieldError(name: keyof ItemForm, value: string | boolean): string | undefined {
  const result = itemFormSchema.shape[name].safeParse(value)
  if (result.success) return undefined
  return result.error.issues[0]?.message
}

const TEXT_FIELDS: Record<
  ItemTextKey,
  {
    label: string
    help: FieldHelpContent
    required?: boolean
    inputMode?: 'numeric' | 'decimal'
    mono?: boolean
    autoFocus?: boolean
    lockOnEdit?: boolean
    filter?: Filter
    selectAll?: boolean
    hint?: (editing: boolean) => string | undefined
  }
> = {
  name: {
    label: 'Name',
    required: true,
    autoFocus: true,
    help: FIELD_HELP.item.name
  },
  sku: { label: 'SKU', mono: true, help: FIELD_HELP.item.sku },
  hsnSac: { label: 'HSN / SAC', mono: true, help: FIELD_HELP.item.hsnSac },
  gstRate: {
    label: 'GST rate (%)',
    inputMode: 'decimal',
    mono: true,
    filter: 'decimal',
    selectAll: true,
    help: FIELD_HELP.item.gstRate,
    hint: () => 'Type the rate from 0 to 50 as printed on the invoice. Enter 0 for exempt.'
  },
  cessRate: {
    label: 'Cess rate (%)',
    inputMode: 'decimal',
    mono: true,
    filter: 'decimal',
    selectAll: true,
    help: FIELD_HELP.item.cessRate,
    hint: () => 'Leave 0 when the item has no cess.'
  },
  salePrice: {
    label: 'Sale price (INR)',
    inputMode: 'decimal',
    mono: true,
    help: FIELD_HELP.item.salePrice
  },
  purchasePrice: {
    label: 'Purchase price (INR)',
    inputMode: 'decimal',
    mono: true,
    help: FIELD_HELP.item.purchasePrice
  },
  openingQty: {
    label: 'Opening qty',
    inputMode: 'decimal',
    mono: true,
    lockOnEdit: true,
    help: FIELD_HELP.item.openingQty,
    hint: (editing) => (editing ? 'Fixed after the item is created.' : 'Up to 4 decimal places')
  },
  openingRate: {
    label: 'Opening rate (INR)',
    inputMode: 'decimal',
    mono: true,
    lockOnEdit: true,
    help: FIELD_HELP.item.openingRate,
    hint: (editing) => (editing ? 'Fixed after the item is created.' : undefined)
  },
  reorderLevel: {
    label: 'Reorder level',
    inputMode: 'decimal',
    mono: true,
    help: FIELD_HELP.item.reorderLevel,
    hint: (editing) => (editing ? 'Leave blank to keep the current level.' : undefined)
  }
}

const STOCK_GROUP_HELP: FieldHelpContent = {
  summary: 'The group this item belongs to in stock reports.',
  points: ['Optional. Leave it as No group when the item needs no sorting.']
}

export function ItemsPage(): React.JSX.Element {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const [search, setSearch] = useState('')
  const query = useDebouncedValue(search, 250)
  const [includeInactive, setIncludeInactive] = useState(false)
  const [filter, setFilter] = useState<'ALL' | 'LOW' | 'OUT' | 'DEAD' | 'SERVICE'>('ALL')
  const [windowDays, setWindowDays] = useState<AnalysisWindow>(90)
  const [sort, setSort] = useState<ItemSort>('NAME')
  const [today] = useState(() => new Date().toISOString().slice(0, 10))
  // The dashboard checklist links here with ?action=new so the create dialog is
  // already open. Capture it once, then drop the parameter from the URL.
  const [openedFromSetup] = useState(() => params.get('action') === 'new')
  const [open, setOpen] = useState(openedFromSetup)
  const [editing, setEditing] = useState<ItemRow | null>(null)
  const [target, setTarget] = useState<ItemRow | null>(null)

  useEffect(() => {
    if (!openedFromSetup) return
    const next = new URLSearchParams(params)
    next.delete('action')
    setParams(next, { replace: true })
    // Run once: the flag is captured at mount and the parameter is disposable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const list = useQuery({
    queryKey: ['items', query, includeInactive],
    queryFn: () => window.api.items.list(query.trim() || undefined, includeInactive)
  })
  const units = useQuery({
    queryKey: ['units', 'active'],
    queryFn: () => window.api.units.list({ includeInactive: false })
  })
  const summary = useQuery({
    queryKey: ['items', 'summary'],
    queryFn: () => window.api.summaries.items()
  })
  const company = useQuery({
    queryKey: ['company'],
    queryFn: () => window.api.identity.company()
  })
  const tracksStock = company.data?.inventoryMode !== 'NONE'
  const from = windowStart(today, windowDays)
  const flow = useQuery({
    queryKey: ['report', 'stock-flow', from, today],
    queryFn: () => window.api.reports.stockFlow(from, today)
  })
  const baseRows = list.data ?? []

  const analyses = useMemo(
    () => analyseItems(baseRows, flow.data ?? [], { today, windowDays }),
    [baseRows, flow.data, today, windowDays]
  )
  const dead = useMemo(() => deadStock(analyses, { windowDays }), [analyses, windowDays])
  const deadIds = useMemo(() => new Set(dead.map((row) => row.item.id)), [dead])

  const counts = {
    ALL: analyses.length,
    LOW: analyses.filter((row) => row.reorder === REORDER_LABELS.Low).length,
    OUT: analyses.filter((row) => row.reorder === REORDER_LABELS.Out).length,
    DEAD: dead.length,
    SERVICE: analyses.filter((row) => row.item.isService || row.item.tracksInventory === false).length
  }

  const rows = analyses
    .filter((row) => {
      if (filter === 'SERVICE') return row.item.isService || row.item.tracksInventory === false
      if (filter === 'ALL') return true
      if (row.item.isService || row.item.tracksInventory === false) return false
      if (filter === 'LOW') return row.reorder === REORDER_LABELS.Low
      if (filter === 'OUT') return row.reorder === REORDER_LABELS.Out
      if (filter === 'DEAD') return deadIds.has(row.item.id)
      return true
    })
    .sort((a, b) => sortAnalyses(a, b, sort))

  const contributionRows = analyses
    .filter((row) => row.contributionMinor > 0)
    .map((row) => ({ label: row.item.name, valueMinor: row.contributionMinor }))

  const s = summary.data

  const deactivate = useMutation({
    mutationFn: (id: number) => window.api.items.deactivate(id),
    onSuccess: () => {
      toast.success('Item deactivated')
      void queryClient.invalidateQueries({ queryKey: ['items'] })
      setTarget(null)
    },
    onError: (err) => toast.error(errorMessage(err, 'Could not deactivate the item'))
  })

  function show(next: ItemRow | null): void {
    setEditing(next)
    setOpen(true)
  }

  function onSaved(): void {
    setOpen(false)
    void queryClient.invalidateQueries({ queryKey: ['items'] })
    void queryClient.invalidateQueries({ queryKey: ['items', 'summary'] })
    void queryClient.invalidateQueries({ queryKey: ['dashboard', 'summary'] })
    // Opened from the setup checklist: return to the dashboard so the tick and
    // the next step are visible.
    if (openedFromSetup) navigate('/', { replace: true })
  }

  return (
    <div className="mx-auto flex w-full max-w-[1500px] flex-col gap-4 p-6">
      <PageHeader
        title="Items"
        description={`${baseRows.length} ${baseRows.length === 1 ? 'item' : 'items'} on file`}
        actions={
          <Button size="sm" onClick={() => show(null)}>
            <Plus className="size-3.5" strokeWidth={2} />
            New item
          </Button>
        }
      />

      <section className="grid grid-cols-2 gap-px border border-border bg-border xl:grid-cols-4">
        <KpiCard
          label="Inventory value"
          value={formatMinor(s?.inventoryValueMinor ?? 0, 'INR')}
          context="Stock held at cost"
          icon={Boxes}
          tone="success"
        />
        <KpiCard
          label="Items"
          value={String(s?.itemCount ?? 0)}
          context={`${s?.serviceCount ?? 0} services`}
          icon={Package}
        />
        <KpiCard
          label="Low stock"
          value={String(s?.lowStockCount ?? 0)}
          context="At or below reorder level"
          icon={AlertTriangle}
          tone="warning"
        />
        <KpiCard
          label="Out of stock"
          value={String(s?.outOfStockCount ?? 0)}
          context="Nothing on hand"
          icon={CircleSlash}
          tone="stamp"
        />
      </section>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <ChartCard title="Stock value by item" subtitle="Largest inventory balances">
          {s && s.topItems.length > 0 ? (
            <RankedBarsChart
              rows={s.topItems.map((item) => ({ label: item.name, valueMinor: item.valueMinor }))}
              ariaLabel="Stock value by item"
            />
          ) : (
            <p className="py-10 text-center text-[0.8125rem] text-muted-foreground">
              Post a purchase to value your stock.
            </p>
          )}
        </ChartCard>
        <ChartCard
          title={`Contribution by item (${windowDays}d)`}
          subtitle="Top 6 by gross margin on what left the shelf in the window"
        >
          {contributionRows.length > 0 ? (
            <RankedBarsChart
              rows={contributionRows}
              ariaLabel={`Contribution by item (${windowDays}d)`}
            />
          ) : (
            <p className="py-10 text-center text-[0.8125rem] text-muted-foreground">
              No outward movement in this window yet.
            </p>
          )}
        </ChartCard>
      </div>

      <div className="flex flex-wrap items-center gap-2 border border-border bg-card px-2 py-1.5">
        <div className="flex flex-wrap items-center gap-1">
          {(
            [
              ['ALL', 'All items'],
              ['LOW', 'Low stock'],
              ['OUT', 'Out of stock'],
              ['DEAD', 'Dead stock'],
              ['SERVICE', 'Non-stock']
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              aria-pressed={filter === value}
              onClick={() => setFilter(value)}
              className={`flex h-7 items-center gap-1.5 border px-2 text-[0.75rem] transition-colors ${
                filter === value
                  ? 'border-primary bg-accent-soft/60 font-medium text-primary'
                  : 'border-border bg-card text-muted-foreground hover:text-foreground'
              }`}
            >
              {label}
              <span className="font-mono text-[0.6875rem] tabular-nums">{counts[value]}</span>
            </button>
          ))}
        </div>
        <div className="relative min-w-48 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            id="item-search"
            aria-label="Search items"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search name, SKU or HSN"
            className="h-8 border-0 bg-transparent pl-8 text-[0.9375rem] focus-visible:ring-0 dark:bg-transparent"
          />
        </div>
        <label className="flex items-center gap-1.5 text-[0.75rem] text-muted-foreground">
          Window
          <Select
            value={String(windowDays)}
            onValueChange={(value) => setWindowDays(Number(value) as AnalysisWindow)}
          >
            <SelectTrigger aria-label="Analysis window" className="h-7 w-24 text-[0.75rem]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {ANALYSIS_WINDOWS.map((days) => (
                <SelectItem key={days} value={String(days)}>
                  {days} days
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
        <label className="flex items-center gap-1.5 text-[0.75rem] text-muted-foreground">
          Sort
          <Select value={sort} onValueChange={(value) => setSort(value as ItemSort)}>
            <SelectTrigger aria-label="Sort items" className="h-7 w-32 text-[0.75rem]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="NAME">Name</SelectItem>
              <SelectItem value="MARGIN">Margin</SelectItem>
              <SelectItem value="CONTRIBUTION">Contribution</SelectItem>
              <SelectItem value="LAST_SOLD">Last sold</SelectItem>
            </SelectContent>
          </Select>
        </label>
        <label
          htmlFor="item-inactive"
          className="flex cursor-pointer items-center gap-1.5 text-[0.75rem] text-muted-foreground"
        >
          <Checkbox
            id="item-inactive"
            checked={includeInactive}
            onCheckedChange={(checked) => setIncludeInactive(checked === true)}
          />
          Show inactive
        </label>
      </div>

      {list.isError ? (
        <div className="border border-border bg-card px-4 py-8 text-center">
          <p className="text-[0.9375rem] font-medium">Could not load items</p>
          <p className="mt-1 text-[0.875rem] text-muted-foreground">
            {errorMessage(list.error, 'Try again in a moment.')}
          </p>
          <Button variant="outline" size="sm" className="mt-3" onClick={() => void list.refetch()}>
            Try again
          </Button>
        </div>
      ) : rows.length === 0 && !list.isPending ? (
        <EmptyState
          icon={Package}
          title={baseRows.length === 0 ? 'No items yet' : 'No items in this view'}
          description={
            baseRows.length === 0
              ? 'Add the goods and services you sell, with HSN, unit, GST rate and prices.'
              : 'Change the filter or search to see other items.'
          }
          action={
            baseRows.length === 0 ? (
              <Button size="sm" onClick={() => show(null)}>
                <Plus className="size-3.5" strokeWidth={2} />
                New item
              </Button>
            ) : (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setSearch('')
                  setFilter('ALL')
                  setIncludeInactive(false)
                }}
              >
                Clear filters
              </Button>
            )
          }
        />
      ) : (
        <div className="max-h-[calc(100vh-15.5rem)] overflow-auto border border-border bg-card">
          <table className="w-full border-collapse">
            <thead className="sticky top-0 z-10">
              <tr className="bg-muted/95">
                {[
                  'Name',
                  'HSN',
                  'Unit',
                  'Stock group',
                  'GST',
                  'Stock',
                  'Cover',
                  'Sale price',
                  'Landed cost',
                  'Margin',
                  'Status'
                ].map((heading) => (
                  <th
                    key={heading}
                    scope="col"
                    className={`${TH} ${['GST', 'Stock', 'Cover', 'Sale price', 'Landed cost', 'Margin'].includes(heading) ? 'text-right' : ''}`}
                  >
                    {heading}
                  </th>
                ))}
                <th scope="col" className={`${TH} text-right`}>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {list.isPending ? (
                <tr>
                  <td
                    colSpan={12}
                    className="px-3 py-8 text-center text-[0.875rem] text-muted-foreground"
                  >
                    Loading items...
                  </td>
                </tr>
              ) : (
                rows.map((analysis) => {
                  const item = analysis.item
                  const sale = itemPriceSplit(item, 'sale')
                  const purchase = itemPriceSplit(item, 'purchase')
                  return (
                    <tr key={item.id} className="hover:bg-muted/40">
                      <td className={TD}>
                        <div className="flex items-center gap-1.5">
                          <Link
                            to={`/items/${item.id}`}
                            className="text-[0.9375rem] font-medium hover:text-primary hover:underline"
                          >
                            {item.name}
                          </Link>
                          {item.isService ? (
                            <Badge variant="outline" className={TAG}>
                              Service
                            </Badge>
                          ) : item.tracksInventory === false ? (
                            <Badge variant="outline" className={TAG}>
                              Non-stock
                            </Badge>
                          ) : null}
                          {!item.isActive ? (
                            <span className="text-[0.625rem] uppercase tracking-[0.08em] text-muted-foreground">
                              Inactive
                            </span>
                          ) : null}
                        </div>
                        {item.sku ? (
                          <div className="font-mono text-[0.6875rem] text-muted-foreground">
                            {item.sku}
                          </div>
                        ) : null}
                      </td>
                      <td className={`${TD} font-mono text-[0.875rem] text-muted-foreground`}>
                        {item.hsnSac ?? '--'}
                      </td>
                      <td className={`${TD} text-[0.875rem] text-muted-foreground`}>
                        {item.uom ?? '--'}
                      </td>
                      <td className={`${TD} text-[0.875rem] text-muted-foreground`}>
                        {item.stockGroup ?? ''}
                      </td>
                      <td className={`${TD} text-right font-mono text-[0.875rem] tabular-nums`}>
                        {formatRate(item.gstRateBps)}
                        {item.cessRateBps > 0 ? (
                          <div className="text-[0.6875rem] text-muted-foreground">
                            + {formatRate(item.cessRateBps)} cess
                          </div>
                        ) : null}
                      </td>
                      <td
                        className={`${TD} text-right font-mono text-[0.875rem] tabular-nums ${
                          item.isService || item.tracksInventory === false ? 'text-muted-foreground' : ''
                        }`}
                      >
                        {item.isService || item.tracksInventory === false ? '-' : quantity(item.stockQtyE4)}
                      </td>
                      <td className={`${TD} text-right font-mono text-[0.875rem] tabular-nums`}>
                        {item.isService || item.tracksInventory === false ? (
                          <span className="text-muted-foreground">—</span>
                        ) : analysis.coverDays === null ? (
                          <span className="text-[0.75rem] text-muted-foreground">No movement</span>
                        ) : (
                          coverText(analysis.coverDays)
                        )}
                        {!item.isService && item.tracksInventory !== false ? (
                          <div className="text-[0.625rem] font-normal text-muted-foreground">
                            {analysis.lastOutwardDate
                              ? `Last sold ${analysis.lastOutwardDate}`
                              : 'Not sold'}
                          </div>
                        ) : null}
                      </td>
                      <td className={`${TD} text-right font-mono text-[0.875rem] tabular-nums`}>
                        {formatMinor(sale.grossMinor, 'INR')}
                        <div className="text-[0.6875rem] font-normal text-muted-foreground">
                          Taxable {formatMinor(sale.taxableMinor, 'INR')}
                        </div>
                      </td>
                      <td className={`${TD} text-right font-mono text-[0.875rem] tabular-nums`}>
                        {formatMinor(purchase.grossMinor, 'INR')}
                        <div className="text-[0.6875rem] font-normal text-muted-foreground">
                          Taxable {formatMinor(purchase.taxableMinor, 'INR')}
                        </div>
                      </td>
                      <td className={`${TD} text-right font-mono text-[0.875rem] tabular-nums`}>
                        {analysis.marginPercent === null ? (
                          <span className="text-muted-foreground">—</span>
                        ) : (
                          <span
                            className={
                              analysis.marginPercent < 0 ? 'text-destructive' : 'text-success'
                            }
                          >
                            {analysis.marginPercent > 0 ? '+' : ''}
                            {analysis.marginPercent}%
                          </span>
                        )}
                      </td>
                      <td className={TD}>
                        <StatusPill tone={REORDER_TONES[analysis.reorder]}>
                          {REORDER_LABELS[analysis.reorder]}
                        </StatusPill>
                      </td>
                      <td className={`${TD} text-right`}>
                        <div className="flex justify-end gap-0.5">
                          <Button variant="ghost" size="xs" onClick={() => show(item)}>
                            Edit
                          </Button>
                          {item.isActive ? (
                            <Button
                              variant="ghost"
                              size="xs"
                              className="text-muted-foreground hover:text-destructive"
                              onClick={() => setTarget(item)}
                            >
                              Deactivate
                            </Button>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  )
                })
              )}
            </tbody>
          </table>
        </div>
      )}

      {open ? (
        <ItemDialog
          open={open}
          onOpenChange={setOpen}
          item={editing}
          units={units.data ?? []}
          tracksStock={tracksStock}
          onSaved={onSaved}
        />
      ) : null}

      <ConfirmDialog
        open={target !== null}
        onOpenChange={(next) => {
          if (!next && !deactivate.isPending) setTarget(null)
        }}
        title="Deactivate this item?"
        description={
          target ? `${target.name} stays on past vouchers but is hidden from new entries.` : ''
        }
        confirmLabel="Deactivate"
        destructive
        isPending={deactivate.isPending}
        onConfirm={() => {
          if (target) deactivate.mutate(target.id)
        }}
      />
    </div>
  )
}

/**
 * Item capture dialog. Validation runs on blur, then live on change, so an
 * error clears the moment the value is fixed. Required markers and field help
 * come from the shared form primitives.
 */
export function ItemDialog({
  open,
  onOpenChange,
  item,
  units,
  tracksStock = true,
  onSaved
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  item: ItemRow | null
  units: { id: number; name: string; symbol: string }[]
  tracksStock?: boolean
  onSaved: (saved?: ItemRow) => void
}): React.JSX.Element {
  const queryClient = useQueryClient()
  const editing = item !== null

  // Same key the Stock Groups page uses, so one invalidation refreshes both.
  const stockGroups = useQuery({
    queryKey: ['stockGroups'],
    queryFn: () => window.api.stockGroups.list()
  })

  const save = useMutation({
    mutationFn: (input: ItemSave) =>
      input.id
        ? window.api.items.update({
            ...input.payload,
            id: input.id,
            reorderLevelE4: input.reorderLevelE4
          })
        : window.api.items.create({ ...input.payload, reorderLevelE4: input.reorderLevelE4 ?? 0 }),
    onSuccess: (saved) => {
      toast.success(editing ? 'Item updated' : 'Item added')
      void queryClient.invalidateQueries({ queryKey: ['items'] })
      onSaved(saved)
    },
    onError: (err) => toast.error(errorMessage(err, 'Could not save the item'))
  })

  const form = useForm({
    defaultValues: item ? toForm(item) : blankForm(),
    // The dialog reveals every error and focuses the first one instead of
    // disabling submit, so invalid attempts must reach validation.
    canSubmitWhenInvalid: true,
    validators: { onSubmit: itemFormSchema },
    onSubmitInvalid: ({ formApi }) => focusFirstError(formApi),
    onSubmit: ({ value }) => {
      const payload: ItemPayload = {
        name: value.name.trim(),
        sku: value.sku.trim() || null,
        hsnSac: value.hsnSac.trim() || null,
        uomId: Number(value.uomId) || null,
        stockGroupId: Number(value.stockGroupId) || null,
        gstRateBps: toBps(value.gstRate),
        cessRateBps: toBps(value.cessRate),
        isService: value.isService,
        tracksInventory: value.isService ? false : value.tracksInventory,
        salePriceMinor: toMinor(value.salePrice),
        purchasePriceMinor: toMinor(value.purchasePrice),
        salePriceIncludesTax: value.salePriceIncludesTax,
        // Purchase lines post tax-exclusive; the item form never stores an
        // inclusive purchase price.
        purchasePriceIncludesTax: false,
        openingQtyE4: toE4(value.openingQty),
        openingRateMinor: toMinor(value.openingRate)
      }
      save.mutate({
        id: item?.id,
        payload,
        // The list row has no reorder level, so a blank field keeps the stored one.
        reorderLevelE4: value.reorderLevel.trim()
          ? toE4(value.reorderLevel)
          : editing
            ? undefined
            : 0
      })
    }
  })

  const values = useStore(form.store, (state) => state.values)
  // Inactive groups stay hidden, except the one this item already holds so an
  // edit never silently drops it.
  const stockGroupOptions = (stockGroups.data ?? []).filter(
    (group) => group.isActive || String(group.id) === values.stockGroupId
  )
  // Radix only learns option text when the list opens, so the trigger needs the
  // current name passed in to show it before the first open.
  const stockGroupLabel =
    stockGroupOptions.find((group) => String(group.id) === values.stockGroupId)?.name ??
    'No group'
  const gstRateBps = toBps(values.gstRate)
  const cessRateBps = toBps(values.cessRate)
  const saleSplit = values.salePriceIncludesTax
    ? splitInclusivePrice(toMinor(values.salePrice), gstRateBps, cessRateBps)
    : grossFromExclusive(toMinor(values.salePrice), gstRateBps, cessRateBps)
  // A purchase is always entered and posted tax-exclusive; the breakup still
  // shows the landed cost the supplier's tax produces.
  const purchaseSplit = grossFromExclusive(toMinor(values.purchasePrice), gstRateBps, cessRateBps)

  function textField(name: ItemTextKey): React.JSX.Element {
    const meta = TEXT_FIELDS[name]
    return (
      <form.Field
        name={name}
        validators={{
          onBlur: ({ value }) => itemFieldError(name, value),
          onChange: ({ value }) => itemFieldError(name, value),
          onSubmit: ({ value }) => itemFieldError(name, value)
        }}
      >
        {(field) => (
          <FormTextField
            field={field as unknown as FormFieldApi}
            submitted={form.state.isSubmitted}
            label={meta.label}
            required={meta.required}
            help={meta.help}
            inputMode={meta.inputMode}
            mono={meta.mono}
            filter={meta.filter}
            autoFocus={meta.autoFocus}
            onFocus={
              meta.selectAll ? (event) => event.currentTarget.select() : undefined
            }
            disabled={meta.lockOnEdit === true && editing}
            hint={meta.hint?.(editing)}
            afterChange={() => {
              // TanStack Form keeps a blur error until the next blur; editing clears it.
              field.setErrorMap({ onBlur: undefined })
            }}
          />
        )}
      </form.Field>
    )
  }

  /**
   * A price field plus its live breakup. The breakup is the only place the form
   * explains what the typed number means, so it updates on every keystroke.
   * Purchase reads blue and sale reads violet, label, input and breakup alike.
   */
  function priceField(name: 'salePrice' | 'purchasePrice'): React.JSX.Element {
    const sale = name === 'salePrice'
    const split = sale ? saleSplit : purchaseSplit
    const typedMinor = toMinor(values[name])
    const tone = sale ? SALE_TONE : PURCHASE_TONE
    const cessText =
      cessRateBps > 0
        ? ` · Cess ${formatRate(cessRateBps)} ${formatMinor(split.cessMinor, 'INR')}`
        : ''
    return (
      <div
        data-price-panel={sale ? 'sale' : 'purchase'}
        className={cn(
          'flex min-w-0 flex-1 flex-col gap-1.5 rounded-lg border p-3',
          tone.panel,
          tone.label,
          tone.input
        )}
      >
        {textField(name)}
        <div
          className={cn(
            'border px-2.5 py-2 font-mono text-[0.75rem] tabular-nums',
            tone.breakup
          )}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>
              {sale ? 'Sale price' : 'Purchase price'} {formatMinor(typedMinor, 'INR')}
            </span>
            {sale ? (
              <form.Field name="salePriceIncludesTax">
                {(field) => (
                  <label
                    htmlFor="item-sale-includes-tax"
                    className="flex cursor-pointer items-center gap-1.5 font-sans text-[0.75rem] text-foreground"
                  >
                    <Checkbox
                      id="item-sale-includes-tax"
                      checked={field.state.value}
                      onCheckedChange={(checked) => field.handleChange(checked === true)}
                    />
                    Price includes tax
                  </label>
                )}
              </form.Field>
            ) : null}
          </div>
          <p className="mt-1 leading-relaxed">
            {sale
              ? `Taxable ${formatMinor(split.taxableMinor, 'INR')} · GST ${formatRate(gstRateBps)} ${formatMinor(split.gstMinor, 'INR')}${cessText} · Customer pays ${formatMinor(split.grossMinor, 'INR')}`
              : `GST ${formatRate(gstRateBps)} ${formatMinor(split.gstMinor, 'INR')}${cessText} · Landed ${formatMinor(split.grossMinor, 'INR')}`}
          </p>
        </div>
      </div>
    )
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[92vh] sm:w-[920px] sm:max-w-[920px]">
        <DialogHeader>
          <DialogTitle>{editing ? 'Edit item' : 'New item'}</DialogTitle>
          <DialogDescription>
            Prices are stored in rupees; stock keeps four decimal places.
          </DialogDescription>
        </DialogHeader>

        <form
          onSubmit={(event) => {
            event.preventDefault()
            event.stopPropagation()
            void form.handleSubmit()
          }}
          className="flex flex-col gap-4"
          noValidate
        >
          <FormLegend />

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="sm:col-span-2">{textField('name')}</div>
            {textField('sku')}
            {textField('hsnSac')}

            <form.Field
              name="uomId"
              validators={{
                onBlur: ({ value }) => itemFieldError('uomId', value),
                onChange: ({ value }) => itemFieldError('uomId', value),
                onSubmit: ({ value }) => itemFieldError('uomId', value)
              }}
            >
              {(field) => (
                <Field id="item-unit" label="Unit" help={FIELD_HELP.item.uom}>
                  <Select
                    value={field.state.value}
                    onValueChange={(value) => {
                      field.handleChange(value)
                      field.setErrorMap({ onBlur: undefined })
                      void field.validate('change')
                    }}
                  >
                    <SelectTrigger
                      id="item-unit"
                      className="w-full"
                      onBlur={() => {
                        field.handleBlur()
                        void field.validate('blur')
                      }}
                    >
                      <SelectValue placeholder="Choose a unit" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="0">No unit</SelectItem>
                      {units.map((unit) => (
                        <SelectItem key={unit.id} value={String(unit.id)}>
                          {unit.name} ({unit.symbol})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
              )}
            </form.Field>

            {textField('gstRate')}
            {textField('cessRate')}

            {tracksStock ? (
              <form.Field
                name="stockGroupId"
                validators={{
                  onBlur: ({ value }) => itemFieldError('stockGroupId', value),
                  onChange: ({ value }) => itemFieldError('stockGroupId', value),
                  onSubmit: ({ value }) => itemFieldError('stockGroupId', value)
                }}
              >
                {(field) => (
                  <Field id="item-stock-group" label="Stock group" help={STOCK_GROUP_HELP}>
                    <Select
                      value={field.state.value}
                      onValueChange={(value) => {
                        field.handleChange(value)
                        field.setErrorMap({ onBlur: undefined })
                        void field.validate('change')
                      }}
                    >
                      <SelectTrigger
                        id="item-stock-group"
                        className="w-full"
                        onBlur={() => {
                          field.handleBlur()
                          void field.validate('blur')
                        }}
                      >
                        <SelectValue placeholder="No group">{stockGroupLabel}</SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="0">No group</SelectItem>
                        {stockGroupOptions.map((group) => (
                          <SelectItem key={group.id} value={String(group.id)}>
                            <span style={{ paddingLeft: group.depth * 12 }}>{group.name}</span>
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                )}
              </form.Field>
            ) : null}

            <form.Field name="isService">
              {(field) => (
                <Field label="Item type" help={FIELD_HELP.item.service}>
                  <div className="flex flex-wrap items-center gap-x-6 gap-y-2 pt-0.5 text-[0.9375rem]">
                    <label htmlFor="isService" className="flex items-center gap-1.5">
                      <Checkbox
                        id="isService"
                        checked={field.state.value}
                        onCheckedChange={(checked) => {
                          field.handleChange(checked === true)
                          if (checked === true) {
                            form.setFieldValue('tracksInventory', false)
                          }
                        }}
                      />
                      Service item (no stock)
                    </label>
                    {tracksStock ? (
                      <form.Field name="tracksInventory">
                        {(stockField) => (
                          <label htmlFor="tracksInventory" className="flex items-center gap-1.5">
                            <Checkbox
                              id="tracksInventory"
                              checked={stockField.state.value && !values.isService}
                              disabled={values.isService}
                              onCheckedChange={(checked) =>
                                stockField.handleChange(checked === true)
                              }
                            />
                            Track stock for this item
                          </label>
                        )}
                      </form.Field>
                    ) : null}
                  </div>
                </Field>
              )}
            </form.Field>

            <div className="flex flex-col gap-3 sm:col-span-3 sm:flex-row">
              {priceField('purchasePrice')}
              {priceField('salePrice')}
            </div>
            {tracksStock ? (
              <>
                {textField('openingQty')}
                {textField('openingRate')}
                {textField('reorderLevel')}
              </>
            ) : (
              <p className="sm:col-span-3 border border-border bg-muted/40 px-3 py-2 text-[0.8125rem] leading-relaxed text-muted-foreground">
                Stock is not maintained in these books. Items still carry quantity, price and GST
                on bills.
              </p>
            )}
          </div>

          {save.isError ? (
            <p
              role="alert"
              className="border border-destructive/40 bg-destructive/5 px-2.5 py-2 text-[0.875rem] text-destructive"
            >
              {errorMessage(save.error, 'Could not save the item.')}
            </p>
          ) : null}

          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" size="sm">
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" size="sm" disabled={save.isPending}>
              {save.isPending ? 'Saving...' : editing ? 'Save changes' : 'Add item'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
