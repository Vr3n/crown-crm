import { useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, Pencil, Plus, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'

/** The shape every group tree row has. The parts that differ are slots. */
export interface GroupTreeRow {
  id: number
  name: string
  parentId: number | null
  depth: number
  childCount: number
  isActive: boolean
}

export interface GroupTreeProps<T extends GroupTreeRow> {
  rows: T[]
  title: string
  subtitle: string
  ariaLabel: string
  selectedId: number | null
  onSelect: (id: number | null) => void
  onNew: (parentId: number | null) => void
  onEdit: (row: T) => void
  onDelete: (row: T) => void
  mayManage: boolean
  /** Singular noun for the badge and the footer: "account" or "item". */
  countNoun: string
  countOf: (row: T) => number
  /** Trailing text before the count badge, such as the account nature. */
  meta?: (row: T) => React.ReactNode
  /** Rows the system owns. They render, but cannot be edited or deleted. */
  readOnly?: (row: T) => boolean
  emptyLabel?: string
}

/**
 * A flat pre-order list rendered as an ARIA tree.
 *
 * The backend has already ordered the rows and supplied depth. The renderer
 * only decides what is collapsed, so a large tree is still one cheap query.
 *
 * Keyboard model: one row is tabbable at a time (roving tabindex). Up, Down,
 * Home and End move between visible rows. Right expands then enters the first
 * child; Left collapses then goes to the parent. Tab enters at the row that
 * was focused last and leaves the tree from it.
 */
export function GroupTree<T extends GroupTreeRow>({
  rows,
  title,
  subtitle,
  ariaLabel,
  selectedId,
  onSelect,
  onNew,
  onEdit,
  onDelete,
  mayManage,
  countNoun,
  countOf,
  meta,
  readOnly,
  emptyLabel = 'No groups yet.'
}: GroupTreeProps<T>): React.JSX.Element {
  const [collapsed, setCollapsed] = useState<Set<number>>(() => new Set())
  const [focusedId, setFocusedId] = useState<number | null>(null)
  const rowRefs = useRef(new Map<number, HTMLDivElement>())

  const byId = useMemo(() => new Map(rows.map((row) => [row.id, row])), [rows])

  const visible = useMemo(() => {
    const hidden = (row: T): boolean => {
      let parentId = row.parentId
      while (parentId !== null) {
        if (collapsed.has(parentId)) return true
        parentId = byId.get(parentId)?.parentId ?? null
      }
      return false
    }
    return rows.filter((row) => !hidden(row))
  }, [rows, collapsed, byId])
  const visibleIndex = useMemo(
    () => new Map(visible.map((row, index) => [row.id, index])),
    [visible]
  )
  const selected = selectedId === null ? null : byId.get(selectedId)

  // Fall back to the first row when the focused row was collapsed away.
  const activeId =
    focusedId !== null && visibleIndex.has(focusedId) ? focusedId : (visible[0]?.id ?? null)

  const focusRow = (id: number): void => {
    setFocusedId(id)
    rowRefs.current.get(id)?.focus()
  }

  /** True when `id` sits anywhere below `ancestorId`. */
  const isWithin = (id: number, ancestorId: number): boolean => {
    let cursor = byId.get(id)?.parentId ?? null
    while (cursor !== null) {
      if (cursor === ancestorId) return true
      cursor = byId.get(cursor)?.parentId ?? null
    }
    return false
  }

  const toggle = (id: number): void => {
    const collapsing = !collapsed.has(id)
    setCollapsed((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
    // Collapsing the branch a row lives in would strand focus on a hidden row.
    if (collapsing && focusedId !== null && isWithin(focusedId, id)) focusRow(id)
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>, row: T): void => {
    // Keys pressed inside the row's own buttons belong to those buttons.
    if (event.target !== event.currentTarget) return

    const index = visibleIndex.get(row.id)
    if (index === undefined) return

    const go = (next: T | undefined): void => {
      if (!next) return
      event.preventDefault()
      focusRow(next.id)
    }

    const hasChildren = row.childCount > 0
    const isCollapsed = collapsed.has(row.id)

    switch (event.key) {
      case 'ArrowDown':
        go(visible[index + 1])
        break
      case 'ArrowUp':
        go(visible[index - 1])
        break
      case 'Home':
        go(visible[0])
        break
      case 'End':
        go(visible[visible.length - 1])
        break
      case 'ArrowRight':
        if (!hasChildren) break
        if (isCollapsed) {
          event.preventDefault()
          toggle(row.id)
        } else if (visible[index + 1]?.parentId === row.id) {
          go(visible[index + 1])
        }
        break
      case 'ArrowLeft':
        if (hasChildren && !isCollapsed) {
          event.preventDefault()
          toggle(row.id)
        } else if (row.parentId !== null) {
          go(byId.get(row.parentId))
        }
        break
      case 'Enter':
      case ' ':
        event.preventDefault()
        onSelect(row.id)
        break
    }
  }

  return (
    <aside className="flex min-w-0 flex-col border border-border bg-card" aria-label={title}>
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div>
          <h2 className="text-[0.8125rem] font-semibold tracking-[0.02em]">{title}</h2>
          <p className="text-[0.6875rem] text-muted-foreground">{subtitle}</p>
        </div>
        {mayManage ? (
          <Button
            size="xs"
            variant="outline"
            onClick={() => onNew(selectedId)}
            aria-label="New group"
          >
            <Plus className="size-3" strokeWidth={2} />
            New
          </Button>
        ) : null}
      </div>

      <div
        role="tree"
        aria-label={ariaLabel}
        className="max-h-[340px] overflow-auto py-1"
        onKeyDown={(event) => {
          if (event.key === 'Escape') onSelect(null)
        }}
      >
        {visible.length === 0 ? (
          <p className="px-3 py-6 text-center text-[0.8125rem] text-muted-foreground">
            {emptyLabel}
          </p>
        ) : (
          visible.map((row) => {
            const hasChildren = row.childCount > 0
            const isCollapsed = collapsed.has(row.id)
            const isSelected = row.id === selectedId
            const isReadOnly = readOnly?.(row) ?? false
            const count = countOf(row)

            return (
              <div
                key={row.id}
                ref={(element) => {
                  if (element) rowRefs.current.set(row.id, element)
                  else rowRefs.current.delete(row.id)
                }}
                role="treeitem"
                aria-level={row.depth + 1}
                aria-selected={isSelected}
                aria-expanded={hasChildren ? !isCollapsed : undefined}
                tabIndex={row.id === activeId ? 0 : -1}
                className={cn(
                  'group flex min-h-8 items-center gap-1 border-b border-border/60 pr-2 text-[0.8125rem] last:border-b-0 hover:bg-muted/40 focus-visible:bg-muted/60 focus-visible:ring-1 focus-visible:ring-primary/50 focus-visible:ring-inset focus-visible:outline-none',
                  isSelected && 'bg-accent-soft'
                )}
                style={{ paddingLeft: `${8 + row.depth * 14}px` }}
                onClick={() => onSelect(row.id)}
                onFocus={(event) => {
                  if (event.target === event.currentTarget) setFocusedId(row.id)
                }}
                onKeyDown={(event) => handleKeyDown(event, row)}
              >
                <button
                  type="button"
                  tabIndex={-1}
                  className={cn(
                    'grid size-5 shrink-0 place-items-center text-muted-foreground',
                    !hasChildren && 'invisible'
                  )}
                  aria-label={isCollapsed ? `Expand ${row.name}` : `Collapse ${row.name}`}
                  onClick={(event) => {
                    event.stopPropagation()
                    if (hasChildren) toggle(row.id)
                  }}
                >
                  {isCollapsed ? (
                    <ChevronRight className="size-3.5" strokeWidth={1.8} />
                  ) : (
                    <ChevronDown className="size-3.5" strokeWidth={1.8} />
                  )}
                </button>

                <span className="min-w-0 flex-1 truncate">{row.name}</span>
                {meta ? (
                  <span className="hidden font-mono text-[0.625rem] text-muted-foreground sm:inline">
                    {meta(row)}
                  </span>
                ) : null}
                {count > 0 ? (
                  <Badge variant="secondary" className="rounded-none px-1.5 text-[0.625rem]">
                    {count}
                  </Badge>
                ) : null}
                {!row.isActive ? (
                  <Badge variant="outline" className="rounded-none px-1.5 text-[0.625rem]">
                    Inactive
                  </Badge>
                ) : null}

                {mayManage && !isReadOnly && isSelected ? (
                  <span className="ml-1 flex items-center gap-0.5">
                    <Button
                      size="icon"
                      variant="ghost"
                      className="size-6"
                      aria-label={`Edit ${row.name}`}
                      onClick={(event) => {
                        event.stopPropagation()
                        onEdit(row)
                      }}
                    >
                      <Pencil className="size-3" strokeWidth={1.8} />
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      className="size-6 text-muted-foreground hover:text-destructive"
                      aria-label={`Delete ${row.name}`}
                      onClick={(event) => {
                        event.stopPropagation()
                        onDelete(row)
                      }}
                    >
                      <Trash2 className="size-3" strokeWidth={1.8} />
                    </Button>
                  </span>
                ) : null}
              </div>
            )
          })
        )}
      </div>

      {selected ? (
        <div className="border-t border-border px-3 py-2 text-[0.6875rem] text-muted-foreground">
          {selected.childCount} subgroup{selected.childCount === 1 ? '' : 's'} ·{' '}
          {countOf(selected)} {countNoun}
          {countOf(selected) === 1 ? '' : 's'}
        </div>
      ) : null}
    </aside>
  )
}
