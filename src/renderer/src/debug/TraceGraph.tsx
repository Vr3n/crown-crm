import { useMemo } from 'react'
import { buildTree, flattenTree, formatMs, type SpanNode, type SpanRecord } from './model'
import { heatColor, spanColor } from './palette'

/**
 * The data path as a vertical tree.
 *
 * Top-down, not left-to-right: a request reads as a stack of work that descends
 * from the call, and the column is taller than it is wide. Children sit under
 * their parent, siblings side by side, and every edge carries the child's kind
 * colour so the flow from call to statement is visible without reading a label.
 *
 * A command with thirteen statements would be two thousand pixels wide, so a
 * node keeps its first few children and folds the rest into one "+N more" box.
 * The Calls pane still lists every span; the graph stays legible.
 */

const NODE_W = 152
const NODE_H = 36
const COL_GAP = 10
const LEVEL_GAP = 38
const PAD = 16
const CHAR_W = 5.3
const MAX_CHILDREN = 6

interface Placement {
  x: number
  y: number
}

function trim(node: SpanNode): SpanNode {
  const kept = node.children.slice(0, MAX_CHILDREN).map(trim)
  const hidden = node.children.length - kept.length
  if (hidden > 0) {
    kept.push({
      ...node,
      id: `${node.id}~more`,
      parentId: node.id,
      name: `+${hidden} more`,
      durationMs: 0,
      children: [],
      synthetic: true
    })
  }
  return { ...node, children: kept }
}

function layout(nodes: SpanNode[]): { positions: Map<string, Placement>; columns: number } {
  const positions = new Map<string, Placement>()
  let slot = 0

  const walk = (node: SpanNode, depth: number): number => {
    let x: number
    if (node.children.length === 0) {
      x = slot * (NODE_W + COL_GAP)
      slot += 1
    } else {
      const xs = node.children.map((child) => walk(child, depth + 1))
      x = (Math.min(...xs) + Math.max(...xs)) / 2
    }
    positions.set(node.id, { x, y: depth * (NODE_H + LEVEL_GAP) })
    return x
  }

  for (const node of nodes) walk(node, 0)
  return { positions, columns: Math.max(slot, 1) }
}

function fit(text: string, width: number): string {
  const max = Math.max(4, Math.floor(width / CHAR_W))
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

export function TraceGraph({
  spans,
  selectedId,
  onSelect
}: {
  spans: SpanRecord[]
  selectedId: string | null
  onSelect: (id: string) => void
}): React.JSX.Element {
  const tree = useMemo(() => buildTree(spans).map(trim), [spans])
  const flat = useMemo(() => flattenTree(tree), [tree])
  const { positions, columns } = useMemo(() => layout(tree), [tree])

  if (flat.length === 0) {
    return (
      <p className="p-4 text-[0.75rem] text-muted-foreground">
        Pick a call to see how its data moved.
      </p>
    )
  }

  const width = PAD * 2 + columns * NODE_W + (columns - 1) * COL_GAP
  const height = PAD * 2 + Math.max(...[...positions.values()].map((at) => at.y)) + NODE_H

  return (
    <div className="h-full overflow-auto">
      <svg
        width={width}
        height={height}
        role="img"
        aria-label={`Data path for ${flat.length} spans`}
        className="mx-auto block"
      >
        <g transform={`translate(${PAD} ${PAD})`}>
          {flat.map((node) => {
            if (!node.parentId) return null
            const from = positions.get(node.parentId)
            const to = positions.get(node.id)
            if (!from || !to) return null
            const x1 = from.x + NODE_W / 2
            const y1 = from.y + NODE_H
            const x2 = to.x + NODE_W / 2
            const y2 = to.y
            const mid = (y1 + y2) / 2
            return (
              <path
                key={`${node.id}-edge`}
                d={`M ${x1} ${y1} C ${x1} ${mid}, ${x2} ${mid}, ${x2} ${y2}`}
                fill="none"
                stroke={node.synthetic ? 'var(--border)' : spanColor(node.side, node.kind)}
                strokeOpacity={0.45}
                strokeWidth={1.25}
                strokeDasharray={node.synthetic ? '3 3' : undefined}
              />
            )
          })}

          {flat.map((node) => {
            const at = positions.get(node.id)
            if (!at) return null
            const active = node.id === selectedId
            const tone = node.synthetic
              ? 'var(--muted-foreground)'
              : spanColor(node.side, node.kind)
            return (
              <g
                key={node.id}
                transform={`translate(${at.x} ${at.y})`}
                onClick={() => onSelect(node.synthetic ? (node.parentId ?? node.id) : node.id)}
                className="cursor-pointer"
              >
                <title>
                  {node.synthetic
                    ? `${node.name}. The Calls pane lists them all.`
                    : `${node.name} — ${formatMs(node.durationMs)}`}
                </title>
                <rect
                  width={NODE_W}
                  height={NODE_H}
                  fill={active ? 'var(--accent-soft)' : 'var(--card)'}
                  stroke={node.status === 'error' ? 'var(--destructive)' : 'var(--border)'}
                  strokeWidth={active ? 1.5 : 1}
                  strokeDasharray={node.synthetic ? '3 3' : undefined}
                />
                <rect width={3} height={NODE_H} fill={tone} />
                <text x={9} y={13} fontSize={8} letterSpacing={0.5} fill={tone}>
                  {node.synthetic
                    ? 'MORE'
                    : `${node.side === 'renderer' ? 'UI' : 'RUST'} · ${node.kind.toUpperCase()}`}
                </text>
                <text
                  x={9}
                  y={26}
                  fontSize={10}
                  className="fill-foreground"
                  fontWeight={node.synthetic ? 400 : 500}
                >
                  {fit(node.name, NODE_W - 18)}
                </text>
                {!node.synthetic && (
                  <text
                    x={NODE_W - 8}
                    y={13}
                    fontSize={8}
                    textAnchor="end"
                    fill={heatColor(node.durationMs)}
                  >
                    {formatMs(node.durationMs)}
                  </text>
                )}
              </g>
            )
          })}
        </g>
      </svg>
    </div>
  )
}
