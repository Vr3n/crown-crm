import '../assets/main.css'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import DebugPage from './DebugPage'

/**
 * Entry point for the debugger's own window.
 *
 * Deliberately not the app: this window has no session, no router and no query
 * client, so it can never render the product and can never make an RPC that
 * pollutes the traces it is showing. It only reads what the backend recorded.
 */
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <DebugPage />
  </StrictMode>
)
