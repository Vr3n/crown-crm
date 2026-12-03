import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { Sidebar } from '@/components/layout/Sidebar'
import { SessionProvider } from '@/context/session-context'
import { TooltipProvider } from '@/components/ui/tooltip'

beforeEach(() => {
  vi.stubGlobal('localStorage', {
    getItem: vi.fn(() => null),
    setItem: vi.fn(),
    removeItem: vi.fn()
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  document.querySelectorAll('main').forEach((element) => element.remove())
})

function renderSidebar(): { main: HTMLElement } {
  const main = document.createElement('main')
  Object.defineProperty(main, 'scrollHeight', { configurable: true, value: 2000 })
  Object.defineProperty(main, 'clientHeight', { configurable: true, value: 800 })
  main.scrollTop = 0
  document.body.appendChild(main)

  render(
    <MemoryRouter>
      <TooltipProvider>
        <SessionProvider
          value={{
            companyId: 1,
            companySlug: 'crown',
            companyName: 'Crown Books',
            userId: 1,
            userFullName: 'Synthetic Owner',
            userEmail: 'owner@example.test',
            roleId: 1,
            roleName: 'Owner',
            isSuper: true,
            permissions: []
          }}
          onSignOut={vi.fn()}
        >
          <Sidebar />
        </SessionProvider>
      </TooltipProvider>
    </MemoryRouter>
  )
  return { main }
}

describe('sidebar scroll control', () => {
  it('offers to scroll down until the content is at its end, then back up', () => {
    const { main } = renderSidebar()

    expect(screen.getByRole('button', { name: 'Scroll to bottom' })).toBeInTheDocument()

    main.scrollTop = 500
    fireEvent.scroll(main)
    expect(screen.getByRole('button', { name: 'Scroll to bottom' })).toBeInTheDocument()

    main.scrollTop = 1200
    fireEvent.scroll(main)
    expect(screen.getByRole('button', { name: 'Scroll to top' })).toBeInTheDocument()

    main.scrollTop = 300
    fireEvent.scroll(main)
    expect(screen.getByRole('button', { name: 'Scroll to bottom' })).toBeInTheDocument()
  })
})
