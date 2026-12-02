import { useEffect, useRef } from 'react'
import { Navigate, Outlet, useLocation } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { Sidebar } from '@/components/layout/Sidebar'
import { Topbar } from '@/components/layout/Topbar'
import { TooltipProvider } from '@/components/ui/tooltip'

function OnboardingGate({ children }: { children: React.ReactNode }): React.JSX.Element {
  const location = useLocation()
  const profile = useQuery({
    queryKey: ['company', 'profile'],
    queryFn: () => window.api.identity.company(),
    staleTime: 30_000
  })

  // The importer is reachable before numbering so a first run can derive the
  // sales series from the invoice numbers being imported.
  const onboardingImport =
    location.pathname === '/import/excel' &&
    new URLSearchParams(location.search).get('onboarding') === '1'

  if (profile.data && !profile.data.numberingSetupAt && !onboardingImport) {
    return <Navigate to="/setup/numbering" replace />
  }
  return <>{children}</>
}

/**
 * The authenticated shell: an ink navigation rail, a thin top bar, and a
 * scrollable content column. Pages animate in gently on route change.
 */
export function AppLayout(): React.JSX.Element {
  const location = useLocation()
  const mainRef = useRef<HTMLElement>(null)

  useEffect(() => {
    mainRef.current?.scrollTo({ top: 0 })
  }, [location.pathname])

  return (
    <TooltipProvider delayDuration={200}>
      <div className="app-shell flex h-screen overflow-hidden bg-background text-foreground">
        <Sidebar />
        <div className="app-body flex min-w-0 flex-1 flex-col">
          <Topbar />
          <main ref={mainRef} className="app-main min-h-0 flex-1 overflow-y-auto">
            <div key={location.pathname} className="page-in">
              <OnboardingGate>
                <Outlet />
              </OnboardingGate>
            </div>
          </main>
        </div>
      </div>
    </TooltipProvider>
  )
}
