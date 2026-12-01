import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { PackageSearch, Plus } from 'lucide-react'
import { toast } from 'sonner'
import { PageHeader } from '@/components/page-header'
import { EmptyState } from '@/components/empty-state'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { Button } from '@/components/ui/button'
import { can, useSession } from '@/context/session-context'
import { errorMessage } from '../../../../../shared/contracts/errors'
import type { StockGroupRow } from '../../../../../shared/contracts/masters'
import { GroupTree } from '../../accounts/components/group-tree'
import { StockGroupDialog } from '../components/stock-group-dialog'

/**
 * Stock groups are the item side of the chart of accounts: the same tree
 * shape and the same write rules, read from `stockGroups:list`.
 */
export function StockGroupsPage(): React.JSX.Element {
  const queryClient = useQueryClient()
  const session = useSession()
  const mayManage = can(session.permissions, session.isSuper, 'settings.manage')

  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [dialogTarget, setDialogTarget] = useState<StockGroupRow | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<StockGroupRow | null>(null)

  const groups = useQuery({
    queryKey: ['stockGroups'],
    queryFn: () => window.api.stockGroups.list()
  })
  const rows = groups.data ?? []

  const usage = useQuery({
    queryKey: ['stockGroups', 'usage', deleteTarget?.id ?? 0],
    queryFn: () => window.api.stockGroups.usage(deleteTarget!.id),
    enabled: deleteTarget !== null
  })

  const remove = useMutation({
    mutationFn: (id: number) => window.api.stockGroups.delete(id),
    onSuccess: () => {
      toast.success('Stock group deleted')
      void queryClient.invalidateQueries({ queryKey: ['stockGroups'] })
      setDeleteTarget(null)
      setSelectedId(null)
    },
    onError: (err) => toast.error(errorMessage(err, 'Could not delete the stock group'))
  })

  const usageBlocked = (usage.data?.items ?? 0) > 0 || (usage.data?.children ?? 0) > 0
  const items = rows.reduce((sum, row) => sum + row.itemCount, 0)

  return (
    <div className="mx-auto flex w-full max-w-[1100px] flex-col gap-4 p-6">
      <PageHeader
        title="Stock Groups"
        description={`${rows.length} groups holding ${items} item${items === 1 ? '' : 's'}`}
        actions={
          mayManage ? (
            <Button
              size="sm"
              onClick={() => {
                setDialogTarget(null)
                setDialogOpen(true)
              }}
            >
              <Plus className="size-3.5" strokeWidth={2} />
              New group
            </Button>
          ) : undefined
        }
      />

      {groups.isError ? (
        <div className="border border-border bg-card px-4 py-8 text-center">
          <p className="text-[0.9375rem] font-medium">Could not load stock groups</p>
          <p className="mt-1 text-[0.875rem] text-muted-foreground">
            {errorMessage(groups.error, 'Try again in a moment.')}
          </p>
          <Button
            variant="outline"
            size="sm"
            className="mt-3"
            onClick={() => void groups.refetch()}
          >
            Try again
          </Button>
        </div>
      ) : groups.isPending ? (
        <div className="border border-border bg-card p-8 text-[0.875rem] text-muted-foreground">
          Loading stock groups...
        </div>
      ) : rows.length === 0 ? (
        <EmptyState
          icon={PackageSearch}
          title="No stock groups yet"
          description="A stock group sorts items the way account groups sort ledgers. Add one, then assign items to it."
          action={
            mayManage ? (
              <Button size="sm" onClick={() => setDialogOpen(true)}>
                <Plus className="size-3.5" strokeWidth={2} />
                New group
              </Button>
            ) : undefined
          }
        />
      ) : (
        <GroupTree
          rows={rows}
          title="Groups"
          subtitle={`${rows.length} group${rows.length === 1 ? '' : 's'} · ${items} item${items === 1 ? '' : 's'}`}
          ariaLabel="Stock groups"
          selectedId={selectedId}
          onSelect={setSelectedId}
          onNew={(parentId) => {
            setSelectedId(parentId)
            setDialogTarget(null)
            setDialogOpen(true)
          }}
          onEdit={(row) => {
            setDialogTarget(row)
            setDialogOpen(true)
          }}
          onDelete={(row) => setDeleteTarget(row)}
          mayManage={mayManage}
          countNoun="item"
          countOf={(row) => row.itemCount}
          emptyLabel="No stock groups yet."
        />
      )}

      <StockGroupDialog
        key={`${dialogTarget?.id ?? 'new'}-${dialogOpen ? 'open' : 'closed'}-${selectedId ?? 'root'}`}
        open={dialogOpen}
        onOpenChange={(next) => {
          setDialogOpen(next)
          if (!next) setDialogTarget(null)
        }}
        groups={rows}
        target={dialogTarget}
        defaultParentId={selectedId}
        onSaved={() => {
          setDialogOpen(false)
          setDialogTarget(null)
          setSelectedId(null)
        }}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(next) => {
          if (!next && !remove.isPending) setDeleteTarget(null)
        }}
        title="Delete this stock group?"
        description={
          deleteTarget ? (
            <>
              {deleteTarget.name}
              {usage.data ? (
                <>
                  {' '}
                  is used by {usage.data.items} item(s) and {usage.data.children} subgroup(s). A
                  group with either cannot be deleted.
                </>
              ) : (
                ' Checking its usage...'
              )}
            </>
          ) : (
            ''
          )
        }
        confirmLabel={usageBlocked ? 'Cannot delete' : 'Delete group'}
        isPending={remove.isPending || usage.isLoading || usageBlocked}
        destructive
        onConfirm={() => {
          if (deleteTarget && !usageBlocked) remove.mutate(deleteTarget.id)
        }}
      />
    </div>
  )
}
