import { useCallback, useState } from 'react'

/**
 * A pane size that survives a reload.
 *
 * Kept out of `splitter.tsx` so that file only exports a component, which is
 * what fast refresh needs to hot-swap the splitter without remounting the page.
 */

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

export function useStoredSize(
  key: string,
  initial: number,
  min: number,
  max: number
): [number, (next: number) => void] {
  const [size, setSize] = useState(() => {
    if (typeof window === 'undefined') return initial
    try {
      const stored = Number(window.localStorage?.getItem(key))
      return Number.isFinite(stored) && stored > 0 ? clamp(stored, min, max) : initial
    } catch {
      return initial
    }
  })

  const update = useCallback(
    (next: number) => {
      const bounded = clamp(next, min, max)
      setSize(bounded)
      try {
        window.localStorage?.setItem(key, String(bounded))
      } catch {
        // A blocked storage quota must not break resizing.
      }
    },
    [key, min, max]
  )

  return [size, update]
}
