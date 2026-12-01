import { FolderTree } from 'lucide-react'
import { cn } from '@/lib/utils'
import type { ImportGroup } from '@shared/excel-import/types'

const STATUS_LABEL: Record<ImportGroup['status'], string> = {
  create: 'To create',
  reuse: 'Already exists',
  blocked: 'Skipped'
}

export function GroupPreview({ groups }: { groups: ImportGroup[] }): React.JSX.Element | null {
  if (groups.length === 0) return null
  const created = groups.filter((group) => group.status === 'create').length
  const reused = groups.filter((group) => group.status === 'reuse').length
  const blocked = groups.filter((group) => group.status === 'blocked').length

  return (
    <section className="border border-border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2.5">
        <div className="flex items-center gap-2">
          <FolderTree className="size-4 text-info" strokeWidth={1.75} />
          <h2 className="text-[0.9375rem] font-semibold">Account groups</h2>
        </div>
        <span className="text-[0.75rem] text-muted-foreground">
          {created} to create
          {reused > 0 ? `, ${reused} already in your books` : ''}
          {blocked > 0 ? `, ${blocked} skipped` : ''}
        </span>
      </div>
      <p className="border-b border-border px-4 py-2 text-[0.75rem] text-muted-foreground">
        Parents are written before their children. A group that already exists by name is reused,
        not renamed or moved.
      </p>
      <ul className="max-h-[240px] divide-y divide-border overflow-y-auto">
        {groups.map((group) => (
          <li
            key={group.key}
            className="flex flex-wrap items-center justify-between gap-2 px-4 py-1.5"
            style={{ paddingLeft: 16 + Math.min(group.depth, 12) * 14 }}
          >
            <span className="flex min-w-0 items-baseline gap-2">
              <span
                className={cn(
                  'truncate text-[0.875rem]',
                  group.status === 'blocked' && 'text-muted-foreground line-through'
                )}
              >
                {group.name}
              </span>
              {group.status === 'blocked' ? null : (
                <span className="font-mono text-[0.6875rem] uppercase tracking-[0.08em] text-muted-foreground">
                  {group.nature}
                </span>
              )}
            </span>
            <span
              className={cn(
                'text-[0.75rem]',
                group.status === 'blocked' ? 'text-destructive' : 'text-muted-foreground'
              )}
            >
              {STATUS_LABEL[group.status]}
            </span>
          </li>
        ))}
      </ul>
    </section>
  )
}
