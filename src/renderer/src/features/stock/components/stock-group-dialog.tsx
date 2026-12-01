import { useMemo, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { errorMessage } from '../../../../../shared/contracts/errors'
import type {
  CreateStockGroupInput,
  StockGroupRow,
  UpdateStockGroupInput
} from '../../../../../shared/contracts/masters'

interface StockGroupDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  groups: StockGroupRow[]
  target: StockGroupRow | null
  defaultParentId: number | null
  onSaved: () => void
}

export function StockGroupDialog({
  open,
  onOpenChange,
  groups,
  target,
  defaultParentId,
  onSaved
}: StockGroupDialogProps): React.JSX.Element {
  const queryClient = useQueryClient()
  const isEdit = target !== null
  const [name, setName] = useState(target?.name ?? '')
  const [parentId, setParentId] = useState(
    target?.parentId !== null && target?.parentId !== undefined
      ? String(target.parentId)
      : target
        ? 'ROOT'
        : defaultParentId !== null
          ? String(defaultParentId)
          : 'ROOT'
  )
  const [isActive, setIsActive] = useState(target?.isActive ?? true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const byId = useMemo(() => new Map(groups.map((group) => [group.id, group])), [groups])

  const isDescendantOfTarget = (candidate: StockGroupRow): boolean => {
    if (!target) return false
    let cursor = candidate.parentId
    while (cursor !== null) {
      if (cursor === target.id) return true
      cursor = byId.get(cursor)?.parentId ?? null
    }
    return false
  }

  const parentOptions = groups.filter(
    (group) => group.id !== target?.id && !isDescendantOfTarget(group)
  )

  async function submit(event: React.FormEvent): Promise<void> {
    event.preventDefault()
    const trimmed = name.trim()
    if (!trimmed) {
      setError('Stock group name is required')
      return
    }

    setSaving(true)
    setError(null)
    try {
      if (isEdit && target) {
        const input: UpdateStockGroupInput = {
          id: target.id,
          name: trimmed,
          parentId: parentId === 'ROOT' ? null : Number(parentId),
          isActive
        }
        await window.api.stockGroups.update(input)
        toast.success('Stock group updated')
      } else {
        const input: CreateStockGroupInput = {
          name: trimmed,
          parentId: parentId === 'ROOT' ? null : Number(parentId)
        }
        await window.api.stockGroups.create(input)
        toast.success('Stock group added')
      }
      await queryClient.invalidateQueries({ queryKey: ['stockGroups'] })
      onSaved()
    } catch (err) {
      setError(errorMessage(err, 'Could not save the stock group'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[92vh] sm:max-w-[460px]">
        <DialogHeader>
          <DialogTitle>{isEdit ? 'Edit stock group' : 'New stock group'}</DialogTitle>
          <DialogDescription>
            {isEdit
              ? 'Rename the group or move it. Items follow the group, so the stock reports follow too.'
              : 'A stock group classifies items. Pick a parent or make a top-level group.'}
          </DialogDescription>
        </DialogHeader>

        <form
          onSubmit={(event) => {
            event.preventDefault()
            event.stopPropagation()
            void submit(event)
          }}
          className="flex flex-col gap-4"
          noValidate
        >
          <Field id="stock-group-name" label="Name" required>
            <Input
              id="stock-group-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              maxLength={160}
              autoFocus
            />
          </Field>

          <Field
            id="stock-group-parent"
            label="Parent"
            hint={
              target
                ? 'Move the group under another parent.'
                : 'Leave empty to create a top-level group.'
            }
          >
            <Select value={parentId} onValueChange={setParentId}>
              <SelectTrigger id="stock-group-parent" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="ROOT">No parent (top-level group)</SelectItem>
                {parentOptions.map((group) => (
                  <SelectItem key={group.id} value={String(group.id)}>
                    {'·'.repeat(group.depth)} {group.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>

          {isEdit ? (
            <label className="flex cursor-pointer items-center gap-2 text-[0.875rem]">
              <Checkbox
                checked={isActive}
                onCheckedChange={(checked) => setIsActive(checked === true)}
              />
              Active
            </label>
          ) : null}

          {error ? (
            <p
              role="alert"
              className="border border-destructive/40 bg-destructive/5 px-2.5 py-2 text-[0.875rem] text-destructive"
            >
              {error}
            </p>
          ) : null}

          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" size="sm">
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" size="sm" disabled={saving}>
              {saving ? 'Saving...' : isEdit ? 'Save group' : 'Add group'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
