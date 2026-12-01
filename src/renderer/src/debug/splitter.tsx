import { useEffect, useRef, useState } from 'react'

/**
 * A draggable divider between two panes.
 *
 * Three panes stacked and one beside them is only workable if the person can
 * give space to whatever they are reading, so every divider drags and the sizes
 * survive a reload. Keyboard arrows move it too, because a debugger gets driven
 * from the keyboard.
 */

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

export function Splitter({
  orientation,
  size,
  min,
  max,
  onResize,
  label,
  invert = false
}: {
  /** `vertical` is a tall bar that resizes width; `horizontal` resizes height. */
  orientation: 'vertical' | 'horizontal'
  size: number
  min: number
  max: number
  onResize: (next: number) => void
  label: string
  /**
   * The sized pane sits after the divider, not before it. Dragging toward the
   * start then grows the pane, which is what a bottom inspector needs: pull the
   * divider up and the inspector gets taller.
   */
  invert?: boolean
}): React.JSX.Element {
  const dragging = useRef<{ start: number; size: number } | null>(null)
  const [active, setActive] = useState(false)

  useEffect(() => {
    if (!active) return

    function onMove(event: PointerEvent): void {
      const origin = dragging.current
      if (!origin) return
      const delta = (orientation === 'vertical' ? event.clientX : event.clientY) - origin.start
      onResize(clamp(origin.size + (invert ? -delta : delta), min, max))
    }

    function onUp(): void {
      dragging.current = null
      setActive(false)
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
  }, [active, orientation, onResize, min, max, invert])

  const step = 24
  const forward = orientation === 'vertical' ? 'ArrowRight' : 'ArrowDown'
  const backward = orientation === 'vertical' ? 'ArrowLeft' : 'ArrowUp'
  const [shrinkKey, growKey] = invert ? [forward, backward] : [backward, forward]

  return (
    <div
      role="separator"
      aria-orientation={orientation}
      aria-label={label}
      aria-valuenow={Math.round(size)}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      onPointerDown={(event) => {
        event.preventDefault()
        dragging.current = {
          start: orientation === 'vertical' ? event.clientX : event.clientY,
          size
        }
        setActive(true)
      }}
      onKeyDown={(event) => {
        if (event.key === shrinkKey) {
          event.preventDefault()
          onResize(clamp(size - step, min, max))
        } else if (event.key === growKey) {
          event.preventDefault()
          onResize(clamp(size + step, min, max))
        }
      }}
      className={`group relative shrink-0 outline-none ${
        orientation === 'vertical' ? 'w-px cursor-col-resize' : 'h-px cursor-row-resize'
      }`}
    >
      <span className="absolute inset-0 bg-border" />
      <span
        className={`absolute bg-primary/60 transition-opacity ${
          orientation === 'vertical'
            ? 'inset-y-0 -left-[3px] w-[7px]'
            : 'inset-x-0 -top-[3px] h-[7px]'
        } ${active ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100'}`}
      />
    </div>
  )
}
