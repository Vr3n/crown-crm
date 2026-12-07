import { useMemo } from 'react'
import { Link, useParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import {
  ArrowLeft,
  Boxes,
  CircleSlash,
  IndianRupee,
  Layers,
  Package,
  Plus,
  TrendingUp
} from 'lucide-react'
import { PageHeader } from '@/components/page-header'
import { EmptyState } from '@/components/empty-state'
import { KpiCard } from '@/components/ui/kpi-card'
import { StatusPill } from '@/components/ui/status-pill'
import { Button } from '@/components/ui/button'
import { ChartCard } from '@/components/ui/chart-card'
import { MonthlyFlowChart, type FlowPoint } from '@/components/charts/list-charts'
import { ReportAreaChart } from '@/components/charts/report-charts'
import { formatMinor } from '@/lib/money'
import { REORDER_LABELS, REORDER_TONES, itemMargin, reorderState } from '@/lib/item-analysis'
import { monthKeysBetween, monthLabel } from '@/features/reports/report-shaping'

const TH =
  'h-8 whitespace-nowrap border-b border-border bg-muted/60 px-3 text-left text-[0.6875rem] font-semibold uppercase tracking-[0.12em] text-muted-foreground'
const TD = 'h-10 border-b border-border px-3 align-middle'

function fyStart(now = new Date()): string {
  const year = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1
  return `${year}-04-01`
}

function qty(e4: number): string {
  return (e4 / 10000).toLocaleString('en-IN', { maximumFractionDigits: 3 })
}

export function ItemDetailPage(): React.JSX.Element {
  const { id } = useParams()
  const itemId = Number(id)
  const today = new Date().toISOString().slice(0, 10)
  const from = fyStart()

  const item = useQuery({
    queryKey: ['item', itemId],
    queryFn: () => window.api.items.get(itemId),
    enabled: Number.isFinite(itemId)
  })
  const stock = useQuery({
    queryKey: ['report', 'stock'],
    queryFn: () => window.api.reports.stock()
  })
  const movements = useQuery({
    queryKey: ['item', itemId, 'movements', from, today],
    queryFn: () => window.api.reports.stockMovements(itemId, from, today),
    enabled: Number.isFinite(itemId)
  })

  const i = item.data
  const stockRow = (stock.data ?? []).find((row) => row.id === itemId)
  const onHand = i?.stockQtyE4 ?? 0
  const value = stockRow?.valueMinor ?? 0

  const movementRows = movements.data ?? []
  const rows = movementRows.map((row, index) => ({
    ...row,
    balanceE4: movementRows
      .slice(0, index + 1)
      .reduce((sum, entry) => sum + entry.qtyInE4 - entry.qtyOutE4, 0)
  }))
  const monthlyMovement = useMemo<FlowPoint[]>(() => {
    const totals = new Map<string, { inQtyE4: number; outQtyE4: number }>()
    for (const key of monthKeysBetween(from, today)) {
      totals.set(key, { inQtyE4: 0, outQtyE4: 0 })
    }
    for (const row of movementRows) {
      const key = row.date.slice(0, 7)
      const entry = totals.get(key) ?? { inQtyE4: 0, outQtyE4: 0 }
      entry.inQtyE4 += row.qtyInE4
      entry.outQtyE4 += row.qtyOutE4
      totals.set(key, entry)
    }
    return [...totals.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, entry]) => ({
        label: monthLabel(key),
        inQtyE4: entry.inQtyE4,
        outQtyE4: entry.outQtyE4
      }))
  }, [movementRows, from, today])
  const valueTrend = useMemo(() => {
    const movementsByMonth = new Map<string, number>()
    for (const row of movementRows) {
      const key = row.date.slice(0, 7)
      movementsByMonth.set(
        key,
        (movementsByMonth.get(key) ?? 0) + (row.qtyInE4 - row.qtyOutE4) * row.unitCostMinor
      )
    }
    const netValueE4Minor = [...movementsByMonth.values()].reduce((sum, delta) => sum + delta, 0)
    const openingValueMinor = value - Math.round(netValueE4Minor / 10_000)
    const keys = monthKeysBetween(from, today)
    return keys.map((key, index) => {
      const runningE4Minor = keys
        .slice(0, index + 1)
        .reduce((sum, month) => sum + (movementsByMonth.get(month) ?? 0), 0)
      return {
        label: monthLabel(key),
        primaryMinor: openingValueMinor + Math.round(runningE4Minor / 10_000)
      }
    })
  }, [movementRows, from, today, value])

  if (item.isPending) {
    return <div className="p-6 text-[0.875rem] text-muted-foreground">Loading item...</div>
  }

  if (item.isError || !i) {
    return (
      <div className="mx-auto flex w-full max-w-[1200px] flex-col gap-4 p-6">
        <Link
          to="/items"
          className="inline-flex items-center gap-1 text-[0.875rem] text-muted-foreground"
        >
          <ArrowLeft className="size-3.5" /> Back
        </Link>
        <EmptyState
          icon={Package}
          title="Item not found"
          description="It may have been removed or belongs to another company."
          action={
            <Button variant="outline" size="sm" asChild>
              <Link to="/items">Back to items</Link>
            </Button>
          }
        />
      </div>
    )
  }

  const margin = itemMargin(i)
  const tracked = !i.isService && i.tracksInventory !== false
  const reorder = reorderState(i)
  const out = reorder === REORDER_LABELS.Out
  const low = reorder === REORDER_LABELS.Low
  const ratio = i.reorderLevelE4 > 0 ? Math.min(1, Math.max(0, onHand / i.reorderLevelE4)) : 0

  return (
    <div className="mx-auto flex w-full max-w-[1400px] flex-col gap-4 p-6">
      <Link
        to="/items"
        className="inline-flex w-fit items-center gap-1 text-[0.875rem] text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-3.5" /> Items
      </Link>

      <PageHeader
        title={i.name}
        description={
          [
            i.sku ? `SKU ${i.sku}` : null,
            i.hsnSac ? `HSN ${i.hsnSac}` : null,
            i.uom,
            i.gstRateBps > 0 ? `${(i.gstRateBps / 100).toFixed(0)}% GST` : null,
            i.cessRateBps > 0 ? `${(i.cessRateBps / 100).toFixed(0)}% cess` : null,
            i.isService ? 'Service' : i.tracksInventory === false ? 'Non-stock' : i.stockGroup
          ]
            .filter(Boolean)
            .join(' · ') || 'No code or group on file'
        }
        actions={
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" asChild>
              <Link to="/purchases/new">
                <Plus className="size-3.5" strokeWidth={2} />
                New bill
              </Link>
            </Button>
            <Button size="sm" asChild>
              <Link to="/sales/new">
                <Plus className="size-3.5" strokeWidth={2} />
                New invoice
              </Link>
            </Button>
          </div>
        }
      />

      <section className="grid grid-cols-2 gap-px border border-border bg-border xl:grid-cols-4">
        <KpiCard
          label="On hand"
          value={tracked ? qty(onHand) : i.isService ? 'Service' : 'Non-stock'}
          context={
            !tracked
              ? i.isService
                ? 'Not tracked as stock'
                : 'Not counted as stock'
              : out
                ? 'Out of stock'
                : low
                  ? 'At or below reorder'
                  : 'Available to sell'
          }
          icon={Layers}
          tone={out ? 'stamp' : low ? 'warning' : 'success'}
        />
        <KpiCard
          label="Stock value"
          value={formatMinor(value, 'INR')}
          context="At weighted cost"
          icon={Boxes}
        />
        <KpiCard
          label="Reorder level"
          value={tracked ? qty(i.reorderLevelE4) : '—'}
          context={
            !tracked
              ? i.isService
                ? 'Tracked per service'
                : 'Not counted as stock'
              : i.reorderLevelE4 > 0
                ? 'Low-stock trigger'
                : 'Not set'
          }
          icon={CircleSlash}
          tone="warning"
        />
        <KpiCard
          label="Margin"
          value={
            margin.marginPercent === null
              ? '—'
              : `${margin.marginPercent > 0 ? '+' : ''}${margin.marginPercent}%`
          }
          context={`Sale ${formatMinor(margin.saleGrossMinor, 'INR')} · Landed ${formatMinor(margin.landedCostMinor, 'INR')}`}
          icon={TrendingUp}
          tone={margin.marginPercent !== null && margin.marginPercent < 0 ? 'stamp' : 'primary'}
        />
      </section>

      {tracked ? (
        <div className="border border-border bg-card p-4">
          <div className="flex items-center justify-between gap-4">
            <div>
              <h2 className="text-[0.9375rem] font-semibold">Stock position</h2>
              <p className="mt-0.5 text-[0.75rem] text-muted-foreground">
                {i.reorderLevelE4 > 0
                  ? `On hand ${qty(onHand)} of a ${qty(i.reorderLevelE4)} reorder level.`
                  : 'Set a reorder level to see a low-stock warning here.'}
              </p>
            </div>
            <StatusPill tone={REORDER_TONES[reorder]}>{REORDER_LABELS[reorder]}</StatusPill>
          </div>
          {i.reorderLevelE4 > 0 ? (
            <span className="mt-3 block h-2 overflow-hidden bg-muted" aria-hidden>
              <span
                className={`block h-full ${out ? 'bg-destructive' : low ? 'bg-warning' : 'bg-success'}`}
                style={{ width: `${ratio * 100}%` }}
              />
            </span>
          ) : null}
        </div>
      ) : null}

      {tracked && movementRows.length > 0 ? (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          <ChartCard title="Monthly movement" subtitle="Quantity in and out this financial year">
            <MonthlyFlowChart
              points={monthlyMovement}
              ariaLabel="Monthly stock movement in and out"
            />
          </ChartCard>
          <ChartCard
            title="Stock value trend"
            subtitle="Closing value from this financial year's movements"
          >
            <ReportAreaChart
              points={valueTrend}
              primaryLabel="Stock value"
              ariaLabel="Stock value trend"
            />
          </ChartCard>
        </div>
      ) : null}

      <div className="flex items-center justify-between gap-2">
        <h2 className="text-[0.9375rem] font-semibold">Stock movements</h2>
        <span className="text-[0.75rem] text-muted-foreground">This financial year</span>
      </div>

      {!tracked ? (
        <EmptyState
          icon={Package}
          title={i.isService ? 'Services do not hold stock' : 'This item does not hold stock'}
          description={
            i.isService
              ? 'A service is sold without a quantity on hand, so there are no movements to show.'
              : 'Stock tracking is off for this item. Bills still record its quantity, price and GST.'
          }
        />
      ) : rows.length === 0 ? (
        <EmptyState
          icon={Boxes}
          title="No movements this year"
          description="Post a purchase bill or a sales invoice for this item and its movements appear here."
        />
      ) : (
        <div className="overflow-auto border border-border bg-card">
          <table className="w-full border-collapse text-[0.875rem]">
            <thead className="sticky top-0 z-10">
              <tr className="bg-muted/95">
                <th className={TH}>Date</th>
                <th className={TH}>Document</th>
                <th className={TH}>Party</th>
                <th className={`${TH} text-right`}>In</th>
                <th className={`${TH} text-right`}>Out</th>
                <th className={`${TH} text-right`}>Balance</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id} className="hover:bg-muted/30">
                  <td className={`${TD} font-mono text-muted-foreground`}>{row.date}</td>
                  <td className={TD}>
                    <Link
                      to={`/vouchers/${row.voucherId}`}
                      className="font-mono font-medium hover:text-primary hover:underline"
                    >
                      {row.number}
                    </Link>
                    <span className="ml-2 text-[0.75rem] text-muted-foreground">{row.type}</span>
                  </td>
                  <td className={`${TD} text-muted-foreground`}>{row.partyName ?? '—'}</td>
                  <td className={`${TD} text-right font-mono tabular-nums`}>
                    {row.qtyInE4 > 0 ? qty(row.qtyInE4) : '—'}
                  </td>
                  <td className={`${TD} text-right font-mono tabular-nums`}>
                    {row.qtyOutE4 > 0 ? qty(row.qtyOutE4) : '—'}
                  </td>
                  <td className={`${TD} text-right font-mono font-semibold tabular-nums`}>
                    {qty(row.balanceE4)}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t-2 border-ink bg-muted/40 font-semibold">
                <td className="px-3 py-2.5" colSpan={3}>
                  Closing balance
                </td>
                <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                  {qty(rows.reduce((sum, row) => sum + row.qtyInE4, 0))}
                </td>
                <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                  {qty(rows.reduce((sum, row) => sum + row.qtyOutE4, 0))}
                </td>
                <td className="px-3 py-2.5 text-right font-mono tabular-nums">{qty(onHand)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}

      <div className="flex items-center justify-end gap-3 border-t border-border pt-3 text-[0.875rem] text-muted-foreground">
        <span>Opening and closing values come from posted vouchers only.</span>
        <span className="inline-flex items-center gap-1 font-mono text-foreground">
          <IndianRupee className="size-3.5" />
          {formatMinor(value, 'INR')}
        </span>
      </div>
    </div>
  )
}
