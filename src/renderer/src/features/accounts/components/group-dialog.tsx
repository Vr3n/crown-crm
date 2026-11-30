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
  AccountGroupNature,
  AccountGroupRow,
  CreateAccountGroupInput,
  UpdateAccountGroupInput
} from '../../../../../shared/contracts/masters'

const NATURES: { value: AccountGroupNature; label: string }[] = [
  { value: 'ASSET', label: 'Asset' },
  { value: 'LIABILITY', label: 'Liability' },
  { value: 'EQUITY', label: 'Equity' },
  { value: 'INCOME', label: 'Income' },
  { value: 'EXPENSE', label: 'Expense' }
]

interface GroupDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  groups: AccountGroupRow[]
  target: AccountGroupRow | null
  defaultParentId: number | null
  onSaved: () => void
}

export function GroupDialog({
  open,
  onOpenChange,
  groups,
  target,
  defaultParentId,
  onSaved
}: GroupDialogProps): React.JSX.Element {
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
  const [nature, setNature] = useState<AccountGroupNature>(target?.nature ?? 'ASSET')
  const [isActive, setIsActive] = useState(target?.isActive ?? true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const byId = useMemo(() => new Map(groups.map((group) => [group.id, group])), [groups])

  const isDescendantOfTarget = (candidate: AccountGroupRow): boolean => {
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

  const selectedParent =
    parentId === 'ROOT' ? null : groups.find((group) => String(group.id) === parentId) ?? null

  async function submit(event: React.FormEvent): Promise<void> {
    event.preventDefault()
    const trimmed = name.trim()
    if (!trimmed) {
      setError('Account group name is required')
      return
    }

    setSaving(true)
    setError(null)
    try {
      if (isEdit && target) {
        const input: UpdateAccountGroupInput = {
          id: target.id,
          name: trimmed,
          parentId: parentId === 'ROOT' ? null : Number(parentId),
          isActive
        }
        await window.api.accounts.groupUpdate(input)
        toast.success('Group updated')
      } else {
        const input: CreateAccountGroupInput = {
          name: trimmed,
          parentId: parentId === 'ROOT' ? null : Number(parentId),
          ...(parentId === 'ROOT' ? { nature } : {})
        }
        await window.api.accounts.groupCreate(input)
        toast.success('Group added')
      }
      await queryClient.invalidateQueries({ queryKey: ['accounts'] })
      onSaved()
    } catch (err) {
      setError(errorMessage(err, 'Could not save the group'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[92vh] sm:max-w-[460px]">
        <DialogHeader>
          <DialogTitle>{isEdit ? 'Edit group' : 'New group'}</DialogTitle>
          <DialogDescription>
            {isEdit
              ? 'Rename the group or move it. Accounts follow the group, so the reports follow too.'
              : 'A group classifies accounts. Pick a parent or make a primary group.'}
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
          <Field id="group-name" label="Name" required>
            <Input
              id="group-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              maxLength={160}
              autoFocus
            />
          </Field>

          <Field
            id="group-parent"
            label="Parent"
            hint={
              selectedParent
                ? `Nature follows the parent: ${selectedParent.nature}`
                : 'A primary group needs a nature.'
            }
          >
            <Select value={parentId} onValueChange={setParentId}>
              <SelectTrigger id="group-parent" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="ROOT">No parent (primary group)</SelectItem>
                {parentOptions.map((group) => (
                  <SelectItem key={group.id} value={String(group.id)}>
                    {'·'.repeat(group.depth)} {group.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>

          {!isEdit && parentId === 'ROOT' ? (
            <Field id="group-nature" label="Nature" required>
              <Select
                value={nature}
                onValueChange={(value) => setNature(value as AccountGroupNature)}
              >
                <SelectTrigger id="group-nature" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {NATURES.map((entry) => (
                    <SelectItem key={entry.value} value={entry.value}>
                      {entry.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          ) : (
            <p className="border border-border bg-muted/40 px-2.5 py-2 text-[0.8125rem] text-muted-foreground">
              {isEdit && parentId === 'ROOT'
                ? `Primary group nature: ${target?.nature ?? nature}.`
                : 'Nature is inherited from the parent group.'}
            </p>
          )}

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
