import { useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { BookOpen, FileSpreadsheet } from 'lucide-react'
import { SetupShell } from '@/components/layout/SetupShell'
import { NumberingPage } from '@/features/numbering/pages/NumberingPage'

const CARD =
  'group flex w-full items-start gap-3 border border-border bg-card px-4 py-4 text-left transition-colors hover:border-rule-strong'

/**
 * The only first-run screen. The first question is whether the books come from
 * Excel, because imported invoice numbers decide the sales series. Numbering
 * follows, and saving it opens the dashboard.
 */
export function SetupNumberingPage(): React.JSX.Element {
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const imported = searchParams.get('imported') === '1'
  const derived = searchParams.get('derived') === '1'
  const profile = useQuery({
    queryKey: ['company', 'profile'],
    queryFn: () => window.api.identity.company(),
    staleTime: 30_000
  })
  const [blankBooks, setBlankBooks] = useState(false)

  if (profile.isPending) {
    return (
      <SetupShell
        title="Setting up Crown Books"
        description="Checking this company before the first voucher."
      >
        <div
          role="status"
          className="border border-border bg-card px-4 py-8 text-center text-[0.875rem] text-muted-foreground"
        >
          Loading your company...
        </div>
      </SetupShell>
    )
  }

  const numberingPhase = Boolean(profile.data?.numberingSetupAt) || imported || blankBooks

  if (!numberingPhase) {
    return (
      <SetupShell
        title="Bring your books with you"
        description="Importing lines the sales numbering up with the invoice numbers you already print. Nothing is saved until you press Import."
      >
        <div className="grid max-w-[860px] gap-3 sm:grid-cols-2">
          <button
            type="button"
            className={CARD}
            onClick={() => navigate('/import/excel?onboarding=1')}
          >
            <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center border border-border bg-muted/60">
              <FileSpreadsheet className="size-4" strokeWidth={1.75} />
            </span>
            <span className="min-w-0">
              <span className="block text-[0.9375rem] font-medium">Import from Excel</span>
              <span className="mt-1 block text-[0.875rem] leading-relaxed text-muted-foreground">
                Bring purchase bills or sales invoices from a spreadsheet. Your sales numbering is
                aligned with the invoice numbers you already print.
              </span>
            </span>
          </button>

          <button type="button" className={CARD} onClick={() => setBlankBooks(true)}>
            <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center border border-border bg-muted/60">
              <BookOpen className="size-4" strokeWidth={1.75} />
            </span>
            <span className="min-w-0">
              <span className="block text-[0.9375rem] font-medium">Start with blank books</span>
              <span className="mt-1 block text-[0.875rem] leading-relaxed text-muted-foreground">
                Begin with an empty ledger and choose the series and starting number yourself.
              </span>
            </span>
          </button>
        </div>
        <p className="mt-4 max-w-[70ch] text-[0.8125rem] text-muted-foreground">
          You can import later from the Import page. Importing after numbering starts keeps the
          series you pick here.
        </p>
      </SetupShell>
    )
  }

  return (
    <SetupShell
      title="Number your vouchers"
      description="Check the series and starting number for each document. The preview shows exactly what the next posted voucher will be called. You can change this later from Company settings."
    >
      <div className="flex flex-col gap-4">
        {derived ? (
          <p className="border border-border bg-accent-soft/50 px-4 py-3 text-[0.875rem] leading-relaxed">
            Your sales numbering was aligned with the imported invoices. Review the next number and
            save.
          </p>
        ) : imported ? (
          <p className="border border-border bg-accent-soft/50 px-4 py-3 text-[0.875rem] leading-relaxed">
            Your data is imported. Review the numbering below.
          </p>
        ) : null}
        <NumberingPage embedded onSaved={() => navigate('/', { replace: true })} />
      </div>
    </SetupShell>
  )
}
