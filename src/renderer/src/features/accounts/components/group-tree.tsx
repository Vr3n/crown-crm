import { useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, Pencil, Plus, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'
import type { AccountGroupRow } from '../../../../../shared/contracts/masters'

interface GroupTreeProps {
  groups: AccountGroupRow[]
  selectedId: number | null
  onSelect: (id: number | null) => void
  onNew: (parentId: number | null) => void
  onEdit: (group: AccountGroupRow) => void
  onDelete: (group: AccountGroupRow) => void
  mayManage: boolean
}

/**
 * A flat pre-order list from `accounts:groups` rendered as an ARIA tree.
 *
 * The backend has already ordered the rows and supplied depth. The renderer
 * only decides what is collapsed, so a large tree is still one cheap query.
 */
export function GroupTree({
  groups,
  selectedId,
  onSelect,
  onNew,
  onEdit,
  onDelete,
  mayManage
}: GroupTreeProps): React.JSX.Element {
  const [collapsed, setCollapsed] = useState<Set<number>>(() => new Set())

  const byId = useMemo(() => new Map(groups.map((group) => [group.id, group])), [groups])

  const isHidden = (group: AccountGroupRow): boolean => {
    let parentId = group.parentId
    while (parentId !== null) {
      if (collapsed.has(parentId)) return true
      parentId = byId.get(parentId)?.parentId ?? null
    }
    return false
  }

  const visible = groups.filter((group) => !isHidden(group))
  const selected = selectedId === null ? null : byId.get(selectedId)

  const toggle = (id: number): void => {
    setCollapsed((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  return (
    <aside className="flex min-w-0 flex-col border border-border bg-card" aria-label="Account groups">
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div>
          <h2 className="text-[0.8125rem] font-semibold tracking-[0.02em]">Groups</h2>
          <p className="text-[0.6875rem] text-muted-foreground">
            {groups.length} groups · {groups.filter((group) => group.isSystem).length} primary
          </p>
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
        aria-label="Chart of accounts groups"
        className="max-h-[340px] overflow-auto py-1"
        onKeyDown={(event) => {
          if (event.key === 'Escape') onSelect(null)
        }}
      >
        {visible.length === 0 ? (
          <p className="px-3 py-6 text-center text-[0.8125rem] text-muted-foreground">
            No groups yet.
          </p>
        ) : (
          visible.map((group) => {
            const hasChildren = group.childCount > 0
            const isCollapsed = collapsed.has(group.id)
            const isSelected = group.id === selectedId

            return (
              <div
                key={group.id}
                role="treeitem"
                aria-level={group.depth + 1}
                aria-selected={isSelected}
                aria-expanded={hasChildren ? !isCollapsed : undefined}
                tabIndex={0}
                className={cn(
                  'group flex min-h-8 items-center gap-1 border-b border-border/60 pr-2 text-[0.8125rem] last:border-b-0 hover:bg-muted/40 focus-visible:bg-muted/40 focus-visible:outline-none',
                  isSelected && 'bg-accent-soft'
                )}
                style={{ paddingLeft: `${8 + group.depth * 14}px` }}
                onClick={() => onSelect(group.id)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    onSelect(group.id)
                  }
                  if (event.key === 'ArrowRight' && hasChildren && isCollapsed) {
                    event.preventDefault()
                    toggle(group.id)
                  }
                  if (event.key === 'ArrowLeft' && hasChildren && !isCollapsed) {
                    event.preventDefault()
                    toggle(group.id)
                  }
                }}
              >
                <button
                  type="button"
                  className={cn(
                    'grid size-5 shrink-0 place-items-center text-muted-foreground',
                    !hasChildren && 'invisible'
                  )}
                  aria-label={isCollapsed ? `Expand ${group.name}` : `Collapse ${group.name}`}
                  onClick={(event) => {
                    event.stopPropagation()
                    if (hasChildren) toggle(group.id)
                  }}
                >
                  {isCollapsed ? (
                    <ChevronRight className="size-3.5" strokeWidth={1.8} />
                  ) : (
                    <ChevronDown className="size-3.5" strokeWidth={1.8} />
                  )}
                </button>

                <span className="min-w-0 flex-1 truncate">{group.name}</span>
                <span className="hidden font-mono text-[0.625rem] text-muted-foreground sm:inline">
                  {group.nature}
                </span>
                {group.accountCount > 0 ? (
                  <Badge variant="secondary" className="rounded-none px-1.5 text-[0.625rem]">
                    {group.accountCount}
                  </Badge>
                ) : null}
                {!group.isActive ? (
                  <Badge variant="outline" className="rounded-none px-1.5 text-[0.625rem]">
                    Inactive
                  </Badge>
                ) : null}

                {mayManage && !group.isSystem && isSelected ? (
                  <span className="ml-1 flex items-center gap-0.5">
                    <Button
                      size="icon"
                      variant="ghost"
                      className="size-6"
                      aria-label={`Edit ${group.name}`}
                      onClick={(event) => {
                        event.stopPropagation()
                        onEdit(group)
                      }}
                    >
                      <Pencil className="size-3" strokeWidth={1.8} />
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      className="size-6 text-muted-foreground hover:text-destructive"
                      aria-label={`Delete ${group.name}`}
                      onClick={(event) => {
                        event.stopPropagation()
                        onDelete(group)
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
          {selected.accountCount} account{selected.accountCount === 1 ? '' : 's'}
        </div>
      ) : null}
    </aside>
  )
}
