import { useMemo, useState } from 'react'
import { JsonBlock } from './CodeBlock'
import { cellText, flattenPayload, type PayloadType } from './payload'

/**
 * A payload, two ways.
 *
 * The table is the default because reading a result is usually comparing values,
 * and a table puts every leaf on one line with its path. Raw JSON stays one click
 * away for the times the shape itself is the question.
 *
 * Type colour matches the JSON view's tones, so the two modes teach each other.
 */

const TYPE_CLASS: Record<PayloadType, string> = {
  string: 'text-success',
  number: 'text-stamp',
  boolean: 'text-warning',
  null: 'text-muted-foreground',
  object: 'text-muted-foreground',
  array: 'text-muted-foreground'
}

function Toggle({
  mode,
  onChange
}: {
  mode: 'table' | 'raw'
  onChange: (next: 'table' | 'raw') => void
}): React.JSX.Element {
  const options: { id: 'table' | 'raw'; label: string }[] = [
    { id: 'table', label: 'Table' },
    { id: 'raw', label: 'Raw' }
  ]
  return (
    <span className="flex items-center gap-px bg-border">
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          aria-pressed={mode === option.id}
          onClick={() => onChange(option.id)}
          className={`px-2 py-0.5 text-[0.625rem] transition-colors ${
            mode === option.id
              ? 'bg-primary font-medium text-primary-foreground'
              : 'bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground'
          }`}
        >
          {option.label}
        </button>
      ))}
    </span>
  )
}

export function PayloadView({ value }: { value: unknown }): React.JSX.Element {
  const { rows, hidden } = useMemo(() => flattenPayload(value), [value])
  const [mode, setMode] = useState<'table' | 'raw'>(() =>
    typeof value === 'object' && value !== null ? 'table' : 'raw'
  )

  const showTable = mode === 'table' && rows.length > 0

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-7 shrink-0 items-center gap-2 border-b border-border px-3">
        <span className="font-mono text-[0.625rem] text-muted-foreground">
          {showTable
            ? `${rows.length} value${rows.length === 1 ? '' : 's'}${hidden > 0 ? `, ${hidden} hidden` : ''}`
            : 'raw payload'}
        </span>
        <span className="flex-1" />
        <Toggle mode={mode} onChange={setMode} />
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        {showTable ? (
          <table className="w-full table-fixed border-collapse text-left">
            <thead className="sticky top-0 bg-card">
              <tr>
                <th className="w-[38%] border-b border-border px-3 py-1 text-[0.625rem] font-medium uppercase tracking-[0.12em] text-muted-foreground">
                  Key
                </th>
                <th className="border-b border-border px-3 py-1 text-[0.625rem] font-medium uppercase tracking-[0.12em] text-muted-foreground">
                  Value
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row, index) => (
                <tr key={`${row.path}-${index}`} className="align-top hover:bg-muted/40">
                  <td className="break-all border-b border-border/40 px-3 py-1 font-mono text-[0.6875rem] text-muted-foreground">
                    {row.path}
                  </td>
                  <td
                    className={`break-all border-b border-border/40 px-3 py-1 font-mono text-[0.6875rem] ${
                      TYPE_CLASS[row.type]
                    }`}
                  >
                    {cellText(row)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <JsonBlock value={value} />
        )}
      </div>
    </div>
  )
}
