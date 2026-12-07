import { useMemo, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Field } from '@/components/ui/field'
import { formatMinor } from '@/lib/money'
import { errorMessage } from '../../../../../shared/contracts/errors'
import type { InventoryStatus } from '../../../../../shared/contracts/inventory'
import type { ItemRow } from '../../../../../shared/contracts/masters'

interface InventoryModeDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  status: InventoryStatus
  items: ItemRow[]
}

function todayIso(): string {
  return new Date().toISOString().slice(0, 10)
}

function qtyToE4(value: string): number {
  const cleaned = value.replace(/[,\s]/g, '')
  if (!cleaned) return 0
  const parsed = Number(cleaned)
  return Number.isFinite(parsed) ? Math.round(parsed * 10_000) : 0
}

function rateToMinor(value: string): number {
  const cleaned = value.replace(/[₹,\s]/g, '')
  if (!cleaned) return 0
  const parsed = Number(cleaned)
  return Number.isFinite(parsed) ? Math.round(parsed * 100) : 0
}

function minorToText(minor: number): string {
  return (minor / 100).toFixed(2)
}

/**
 * The only way to change the company's stock policy after setup. Opting out
 * freezes or reclassifies the Inventory balance; opting in posts a counted
 * opening stock. Both write an audit row on the backend.
 */
export function InventoryModeDialog({
  open,
  onOpenChange,
  status,
  items
}: InventoryModeDialogProps): React.JSX.Element {
  const queryClient = useQueryClient()
  const stopping = status.mode === 'TRACKED'
  const [effectiveDate, setEffectiveDate] = useState(todayIso)
  const [treatment, setTreatment] = useState<'FREEZE' | 'RECLASSIFY'>('FREEZE')
  const [reason, setReason] = useState('')
  const [confirmZero, setConfirmZero] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [opening, setOpening] = useState<Record<number, { qty: string; rate: string }>>({})

  const stockItems = useMemo(
    () => items.filter((item) => !item.isService && item.isActive),
    [items]
  )
  const openingRows = stockItems
    .map((item) => {
      const entry = opening[item.id] ?? { qty: '', rate: minorToText(item.purchasePriceMinor) }
      const qtyE4 = qtyToE4(entry.qty)
      const rateMinor = rateToMinor(entry.rate)
      return { item, qtyE4, rateMinor, valueMinor: Math.round((qtyE4 * rateMinor) / 10_000) }
    })
    .filter((row) => row.qtyE4 > 0)
  const openingTotal = openingRows.reduce((sum, row) => sum + row.valueMinor, 0)

  const mutation = useMutation({
    mutationFn: () => {
      if (!stopping && openingRows.length === 0 && !confirmZero) {
        throw new Error('Enter the opening stock or confirm the count is zero')
      }
      return window.api.inventory.transition({
        mode: stopping ? 'NONE' : 'TRACKED',
        effectiveDate,
        treatment: stopping ? treatment : undefined,
        openingStock: stopping
          ? undefined
          : openingRows.map((row) => ({
              itemId: row.item.id,
              qtyE4: row.qtyE4,
              rateMinor: row.rateMinor
            })),
        confirmZeroStock: stopping ? undefined : confirmZero,
        reason: reason.trim() || undefined
      })
    },
    onSuccess: (next) => {
      toast.success(
        next.mode === 'TRACKED' ? 'Stock tracking is on' : 'Stock tracking is off'
      )
      void queryClient.invalidateQueries({ queryKey: ['inventory'] })
      void queryClient.invalidateQueries({ queryKey: ['company'] })
      void queryClient.invalidateQueries({ queryKey: ['items'] })
      void queryClient.invalidateQueries({ queryKey: ['report'] })
      onOpenChange(false)
    },
    onError: (err) => setError(errorMessage(err, 'Could not change the stock policy'))
  })

  function updateOpening(itemId: number, key: 'qty' | 'rate', value: string): void {
    const fallbackRate = minorToText(
      stockItems.find((item) => item.id === itemId)?.purchasePriceMinor ?? 0
    )
    setOpening((current) => ({
      ...current,
      [itemId]: {
        qty: current[itemId]?.qty ?? '',
        rate: current[itemId]?.rate ?? fallbackRate,
        [key]: value
      }
    }))
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[620px]">
        <DialogHeader>
          <DialogTitle>{stopping ? 'Stop tracking stock' : 'Start tracking stock'}</DialogTitle>
          <DialogDescription>
            {stopping
              ? 'New bills stop moving stock from the effective date. Every past movement stays in the books.'
              : 'Count what is on hand today. Crown Books posts it as opening stock and starts moving stock on new bills.'}
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-4">
          <Field id="inventory-effective-date" label="Effective date" required>
            <Input
              id="inventory-effective-date"
              type="date"
              value={effectiveDate}
              min={todayIso()}
              onChange={(event) => setEffectiveDate(event.target.value)}
            />
          </Field>

          {stopping ? (
            <>
              <div className="border border-border bg-muted/40 px-3 py-2.5">
                <p className="text-[0.6875rem] font-semibold uppercase tracking-[0.12em] text-muted-foreground">
                  Inventory balance
                </p>
                <p className="mt-1 font-mono text-[1.125rem] tabular-nums">
                  {formatMinor(status.stockValueMinor, 'INR')}
                </p>
              </div>
              <fieldset className="grid gap-2">
                <legend className="text-sm font-medium">What happens to the balance</legend>
                {(
                  [
                    {
                      value: 'FREEZE' as const,
                      label: 'Freeze it',
                      hint: 'The balance stays on the balance sheet and is labelled not maintained. Nothing is posted.'
                    },
                    {
                      value: 'RECLASSIFY' as const,
                      label: 'Move it to cost of goods sold',
                      hint: 'A journal clears Inventory to COGS on the effective date, so the asset does not linger.'
                    }
                  ] as const
                ).map((option) => (
                  <label
                    key={option.value}
                    className="flex cursor-pointer items-start gap-2.5 rounded-md border border-input px-3 py-2.5"
                  >
                    <input
                      type="radio"
                      name="inventory-treatment"
                      value={option.value}
                      checked={treatment === option.value}
                      onChange={() => setTreatment(option.value)}
                      className="mt-0.5 size-3.5 shrink-0 accent-ink"
                    />
                    <span className="min-w-0">
                      <span className="block text-sm font-medium">{option.label}</span>
                      <span className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">
                        {option.hint}
                      </span>
                    </span>
                  </label>
                ))}
              </fieldset>
            </>
          ) : (
            <>
              <div className="max-h-[280px] overflow-y-auto border border-border">
                <table className="w-full text-[0.8125rem]">
                  <thead className="sticky top-0 bg-muted/60">
                    <tr>
                      <th className="px-2 py-1.5 text-left font-semibold">Item</th>
                      <th className="w-24 px-2 py-1.5 text-right font-semibold">Qty</th>
                      <th className="w-28 px-2 py-1.5 text-right font-semibold">Rate</th>
                      <th className="w-28 px-2 py-1.5 text-right font-semibold">Value</th>
                    </tr>
                  </thead>
                  <tbody>
                    {stockItems.map((item) => {
                      const entry = opening[item.id] ?? {
                        qty: '',
                        rate: minorToText(item.purchasePriceMinor)
                      }
                      const qtyE4 = qtyToE4(entry.qty)
                      const value = Math.round((qtyE4 * rateToMinor(entry.rate)) / 10_000)
                      return (
                        <tr key={item.id} className="border-t border-border">
                          <td className="px-2 py-1.5">{item.name}</td>
                          <td className="px-2 py-1">
                            <Input
                              aria-label={`${item.name} opening quantity`}
                              inputMode="decimal"
                              className="h-8 text-right font-mono tabular-nums"
                              value={entry.qty}
                              onChange={(event) =>
                                updateOpening(item.id, 'qty', event.target.value)
                              }
                            />
                          </td>
                          <td className="px-2 py-1">
                            <Input
                              aria-label={`${item.name} opening rate`}
                              inputMode="decimal"
                              className="h-8 text-right font-mono tabular-nums"
                              value={entry.rate}
                              onChange={(event) =>
                                updateOpening(item.id, 'rate', event.target.value)
                              }
                            />
                          </td>
                          <td className="px-2 py-1.5 text-right font-mono tabular-nums">
                            {formatMinor(value, 'INR')}
                          </td>
                        </tr>
                      )
                    })}
                    {stockItems.length === 0 ? (
                      <tr>
                        <td colSpan={4} className="px-3 py-6 text-center text-muted-foreground">
                          Add a goods item before starting stock tracking.
                        </td>
                      </tr>
                    ) : null}
                  </tbody>
                </table>
              </div>
              <div className="flex items-center justify-between gap-3 border border-border bg-muted/40 px-3 py-2">
                <span className="text-[0.8125rem] text-muted-foreground">Opening stock value</span>
                <span className="font-mono text-[0.9375rem] tabular-nums">
                  {formatMinor(openingTotal, 'INR')}
                </span>
              </div>
              {openingTotal === 0 ? (
                <label className="flex items-start gap-2 text-[0.8125rem]">
                  <Checkbox
                    checked={confirmZero}
                    onCheckedChange={(checked) => setConfirmZero(checked === true)}
                    className="mt-0.5"
                  />
                  <span>
                    The physical count is zero. I understand tracking starts with no opening stock.
                  </span>
                </label>
              ) : null}
            </>
          )}

          <Field
            id="inventory-reason"
            label="Reason (optional)"
            hint="Kept with the audit record, e.g. the owner's instruction or the CA's advice."
          >
            <Input
              id="inventory-reason"
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              placeholder="Why the policy is changing"
            />
          </Field>

          {error ? (
            <p role="alert" className="text-[0.8125rem] text-destructive">
              {error}
            </p>
          ) : null}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={mutation.isPending || (!stopping && stockItems.length === 0)}
            onClick={() => {
              setError(null)
              mutation.mutate()
            }}
          >
            {mutation.isPending
              ? 'Saving...'
              : stopping
                ? 'Stop tracking stock'
                : 'Start tracking stock'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
