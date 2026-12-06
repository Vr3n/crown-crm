import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CheckCircle2, Lock, Unlock } from 'lucide-react'
import { useState } from 'react'
import { Link } from 'react-router-dom'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { formatMinor } from '@/lib/money'
import { cn } from '@/lib/utils'
import type { FilingPeriod } from '../../../../../shared/contracts/vouchers'

type Tab = 'SALES' | 'PURCHASE'

function monthLabel(iso: string): string {
  return new Date(`${iso}T00:00:00`).toLocaleDateString('en-IN', {
    month: 'long',
    year: 'numeric'
  })
}

function shortDate(iso: string): string {
  return new Date(`${iso}T00:00:00`).toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short'
  })
}

export function FilingQueue(): React.JSX.Element {
  const queryClient = useQueryClient()
  const [tab, setTab] = useState<Tab>('SALES')
  const { data = [], isLoading } = useQuery({
    queryKey: ['filing', 'queue'],
    queryFn: () => window.api.filing.queue()
  })

  const mark = useMutation({
    mutationFn: (period: FilingPeriod) =>
      window.api.filing.markFiled({ periodId: period.id, requestId: crypto.randomUUID() }),
    onSuccess: (result) => {
      toast.success(`Filed ${monthLabel(result.period.periodStart)}`)
      void queryClient.invalidateQueries({ queryKey: ['filing'] })
      void queryClient.invalidateQueries({ queryKey: ['vouchers'] })
      void queryClient.invalidateQueries({ queryKey: ['dashboard'] })
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : 'Could not file')
  })

  const unmark = useMutation({
    mutationFn: (period: FilingPeriod) =>
      window.api.filing.unmarkFiled({ periodId: period.id, requestId: crypto.randomUUID() }),
    onSuccess: (result) => {
      toast.success(`Reopened ${monthLabel(result.period.periodStart)}`)
      void queryClient.invalidateQueries({ queryKey: ['filing'] })
      void queryClient.invalidateQueries({ queryKey: ['vouchers'] })
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : 'Could not reopen')
  })

  const periods = data
    .map((period) => ({
      ...period,
      bills: period.bills.filter((bill) => bill.type === tab)
    }))
    .filter((period) => period.bills.length > 0)
  const pending = periods.reduce(
    (sum, period) => sum + period.bills.filter((bill) => bill.filingStatus !== 'FILED').length,
    0
  )
  const busy = mark.isPending || unmark.isPending

  return (
    <section className="border border-border bg-card">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border px-4 py-3">
        <div>
          <h2 className="text-[0.9375rem] font-semibold">GST filing queue</h2>
          <p className="mt-0.5 text-[0.8125rem] text-muted-foreground">
            Bills lock for filing on the 10th. {pending} bill{pending === 1 ? '' : 's'} still
            pending in this list. Marking a period files every bill in it.
          </p>
        </div>
        <div className="flex gap-1 border border-border p-0.5">
          {(['SALES', 'PURCHASE'] as const).map((value) => (
            <button
              key={value}
              type="button"
              onClick={() => setTab(value)}
              className={cn(
                'px-3 py-1.5 font-mono text-[0.6875rem] uppercase tracking-[0.12em]',
                tab === value
                  ? 'bg-foreground text-background'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              {value === 'SALES' ? 'Sales' : 'Purchases'}
            </button>
          ))}
        </div>
      </div>

      {isLoading ? (
        <p className="px-4 py-8 text-center text-[0.875rem] text-muted-foreground">
          Loading the filing queue...
        </p>
      ) : periods.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-2 px-4 py-8 text-center">
          <CheckCircle2 className="size-5 text-success" strokeWidth={1.6} />
          <p className="text-[0.875rem] font-medium">Nothing waiting</p>
          <p className="max-w-[42ch] text-[0.8125rem] text-muted-foreground">
            Post a {tab === 'SALES' ? 'sales invoice' : 'purchase bill'} and it will appear here
            with its filing period.
          </p>
        </div>
      ) : (
        periods.map((period) => {
          const total = period.bills.reduce(
            (sum, bill) => ({
              taxable: sum.taxable + bill.taxableMinor,
              tax: sum.tax + bill.taxMinor,
              total: sum.total + bill.totalMinor
            }),
            { taxable: 0, tax: 0, total: 0 }
          )
          const allFiled = period.bills.every((bill) => bill.filingStatus === 'FILED')
          return (
            <div key={period.id} className="border-b border-border last:border-b-0">
              <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <div>
                  <p className="text-[0.9375rem] font-semibold">{monthLabel(period.periodStart)}</p>
                  <p className="mt-0.5 flex items-center gap-1.5 text-[0.8125rem] text-muted-foreground">
                    {period.status === 'OPEN' ? (
                      <>
                        <Unlock className="size-3" /> Editable until {shortDate(period.dueDate)}
                      </>
                    ) : period.status === 'FILED' ? (
                      <>
                        <Lock className="size-3" /> Filed {period.filedAt ? `on ${shortDate(period.filedAt)}` : ''}
                      </>
                    ) : (
                      <>
                        <Lock className="size-3" /> Locked since {shortDate(period.dueDate)}
                      </>
                    )}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-4">
                  <div className="text-right">
                    <p className="font-mono text-[0.875rem] tabular-nums">
                      {formatMinor(total.total, 'INR')}
                    </p>
                    <p className="font-mono text-[0.6875rem] text-muted-foreground">
                      tax {formatMinor(total.tax, 'INR')}
                    </p>
                  </div>
                  {period.status === 'FILED' ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      onClick={() => unmark.mutate(period)}
                    >
                      Unmark filed
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busy || allFiled}
                      onClick={() => mark.mutate(period)}
                    >
                      <CheckCircle2 className="size-3.5" />
                      Mark period filed
                    </Button>
                  )}
                </div>
              </div>
              <div className="overflow-x-auto border-t border-border">
                <table className="w-full border-collapse text-[0.8125rem]">
                  <thead>
                    <tr className="bg-muted/35 text-[0.6875rem] uppercase tracking-[0.1em] text-muted-foreground">
                      <th className="px-4 py-2 text-left font-medium">Bill</th>
                      <th className="px-3 py-2 text-left font-medium">Date</th>
                      <th className="px-3 py-2 text-left font-medium">Party</th>
                      <th className="px-3 py-2 text-right font-medium">Taxable</th>
                      <th className="px-3 py-2 text-right font-medium">Tax</th>
                      <th className="px-3 py-2 text-right font-medium">Total</th>
                      <th className="px-4 py-2 text-right font-medium">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {period.bills.slice(0, 8).map((bill) => (
                      <tr key={bill.id} className="border-t border-border">
                        <td className="px-4 py-2">
                          <Link
                            to={`/vouchers/${bill.id}`}
                            className="font-mono text-primary hover:underline"
                          >
                            {bill.number}
                          </Link>
                        </td>
                        <td className="px-3 py-2 text-muted-foreground">{shortDate(bill.date)}</td>
                        <td className="px-3 py-2">{bill.partyName ?? '-'}</td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums">
                          {formatMinor(bill.taxableMinor, 'INR')}
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums">
                          {formatMinor(bill.taxMinor, 'INR')}
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums">
                          {formatMinor(bill.totalMinor, 'INR')}
                        </td>
                        <td className="px-4 py-2 text-right">
                          <span
                            className={cn(
                              'font-mono text-[0.625rem] uppercase tracking-[0.1em]',
                              bill.filingStatus === 'FILED' ? 'text-success' : 'text-muted-foreground'
                            )}
                          >
                            {bill.filingStatus === 'FILED' ? 'Filed' : 'Pending'}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {period.bills.length > 8 ? (
                  <p className="px-4 pb-3 text-[0.75rem] text-muted-foreground">
                    Showing 8 of {period.bills.length} bills. Marking the period files all of them.
                  </p>
                ) : null}
              </div>
            </div>
          )
        })
      )}
    </section>
  )
}
