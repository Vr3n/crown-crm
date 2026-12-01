import './assets/main.css'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import App from './App'
import { api } from './api'
import { Toaster } from './components/ui/sonner'

// The Electron preload bridge is gone: the renderer owns the API object and
// publishes it on `window.api`, so every existing `window.api.*` call site keeps
// working unchanged.
window.api = api

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      refetchOnWindowFocus: false
    }
  }
})

// The debugger observes the RPC bridge and the query cache from boot, so it has
// the whole session rather than only what happened while its page was open. The
// import is behind `import.meta.env.DEV` and therefore absent from release.
if (import.meta.env.DEV) {
  void import('./debug/capture').then(({ installDebugCapture }) =>
    installDebugCapture(queryClient)
  )
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
      <Toaster />
    </QueryClientProvider>
  </StrictMode>
)
