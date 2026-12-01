/**
 * Turning a payload into rows a person can scan.
 *
 * Raw JSON is correct and slow to read: the key is on one line and the value two
 * lines down, and a nested object pushes everything else out of view. Flattening
 * to `path = value` rows keeps the shape (dotted paths preserve nesting) while
 * putting every leaf on one line, which is what you actually compare.
 *
 * Arrays of objects keep their index in the path, so `lines[2].amount` is
 * addressable without expanding anything.
 */

export type PayloadType = 'string' | 'number' | 'boolean' | 'null' | 'object' | 'array'

export interface PayloadRow {
  path: string
  value: unknown
  type: PayloadType
}

export interface Flattened {
  rows: PayloadRow[]
  /** Rows dropped by the cap, so the view can say how much it hid. */
  hidden: number
}

const DEFAULT_MAX_ROWS = 250

function typeOf(value: unknown): PayloadType {
  if (value === null || value === undefined) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'object') return 'object'
  if (typeof value === 'number') return 'number'
  if (typeof value === 'boolean') return 'boolean'
  return 'string'
}

export function flattenPayload(value: unknown, maxRows = DEFAULT_MAX_ROWS): Flattened {
  const rows: PayloadRow[] = []
  let hidden = 0

  const push = (path: string, entry: unknown, type: PayloadType): void => {
    if (rows.length >= maxRows) {
      hidden += 1
      return
    }
    rows.push({ path, value: entry, type })
  }

  const walk = (entry: unknown, path: string): void => {
    const type = typeOf(entry)

    if (type === 'object') {
      const record = entry as Record<string, unknown>
      const keys = Object.keys(record)
      if (keys.length === 0) {
        push(path, {}, 'object')
        return
      }
      for (const key of keys) walk(record[key], path ? `${path}.${key}` : key)
      return
    }

    if (type === 'array') {
      const items = entry as unknown[]
      if (items.length === 0) {
        push(path, [], 'array')
        return
      }
      for (let index = 0; index < items.length; index += 1) {
        walk(items[index], `${path}[${index}]`)
      }
      return
    }

    push(path || 'value', entry, type)
  }

  walk(value, '')
  return { rows, hidden }
}

/** A one-cell rendering of a leaf. Objects and arrays show their size instead. */
export function cellText(row: PayloadRow): string {
  if (row.type === 'null') return 'null'
  if (row.type === 'object') return '{…}'
  if (row.type === 'array') return `[${(row.value as unknown[]).length}]`
  const text = String(row.value)
  return text.length > 240 ? `${text.slice(0, 239)}…` : text
}

export interface PayloadChange {
  path: string
  pinned: string
  current: string
}

/**
 * The leaves whose values differ between two payloads of the same shape.
 *
 * Only paths present in both are compared. A key that exists on one side is a
 * shape change, and the span diff already says a span was added or removed;
 * listing it here as a changed value would repeat that and read as a false
 * comparison.
 */
export function diffPayload(
  pinned: unknown,
  current: unknown,
  maxRows = DEFAULT_MAX_ROWS
): { changes: PayloadChange[]; hidden: number } {
  const before = flattenPayload(pinned, maxRows)
  const after = flattenPayload(current, maxRows)
  const left = new Map(before.rows.map((row) => [row.path, cellText(row)]))
  const changes: PayloadChange[] = []
  for (const row of after.rows) {
    const was = left.get(row.path)
    const now = cellText(row)
    if (was !== undefined && was !== now) {
      changes.push({ path: row.path, pinned: was, current: now })
    }
  }
  return { changes, hidden: before.hidden + after.hidden }
}
