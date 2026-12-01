/**
 * Colour is doing a job here, not decoration.
 *
 * Three roles, never mixed:
 *   - group  — which burst of work a call belongs to (dot, rail, bar fill)
 *   - kind   — which side produced a span (UI, Rust, SQL)
 *   - status — ok or failed
 *
 * Group colours come from a fixed ring, not from random RGB. Two reasons.
 * Random hues collide often enough to be useless and change between renders. And
 * rotating hue at one lightness and chroma flattens the difference: two blues
 * three groups apart read as the same colour. The ring below alternates hue
 * families and moves lightness with it, so neighbours always differ in more than
 * one dimension.
 *
 * These are used for fills, rails and a 13px label, never body text, so the
 * lightness band is chosen to sit legibly on the cream and the dark surface
 * alike rather than to clear a text-contrast threshold.
 */

const GROUP_COLORS = [
  'oklch(0.58 0.14 250)', // indigo
  'oklch(0.64 0.15 40)', // amber
  'oklch(0.56 0.11 165)', // teal
  'oklch(0.60 0.15 330)', // magenta
  'oklch(0.62 0.12 95)', // olive
  'oklch(0.62 0.10 205)', // sky
  'oklch(0.55 0.13 15)', // rust
  'oklch(0.58 0.13 285)' // violet
]

function pick(index: number): string {
  const length = GROUP_COLORS.length
  return GROUP_COLORS[((index % length) + length) % length]
}

export function groupColor(index: number): string {
  return pick(index)
}

/** Which side produced a span. Distinct hues, so UI and Rust never look alike. */
const SIDE_COLOR: Record<'renderer' | 'backend', string> = {
  renderer: 'var(--primary)',
  backend: 'var(--chart-2)'
}

/** What a span did. SQL gets the warm tone so it separates from the call tree. */
const KIND_COLOR: Record<'rpc' | 'sql', string> = {
  rpc: 'var(--primary)',
  sql: 'var(--stamp)'
}

export function spanColor(side: 'renderer' | 'backend', kind: 'rpc' | 'sql' | 'query'): string {
  return kind === 'sql' ? KIND_COLOR.sql : SIDE_COLOR[side]
}

/**
 * How long is too long.
 *
 * A debugger that paints every number the same colour answers nothing. These
 * bands come from the app's own distribution, not from a generic web budget:
 * SQL here runs under 2ms, an RPC that hits the database lands around 50-100ms,
 * and anything past a quarter second is the kind of call worth opening. The
 * middle band is deliberately neutral so only the outliers shout.
 */
export const HEAT_BANDS = { fast: 16, normal: 100, warm: 250 } as const

export function heatColor(ms: number): string {
  if (ms < HEAT_BANDS.fast) return 'var(--success)'
  if (ms < HEAT_BANDS.normal) return 'var(--muted-foreground)'
  if (ms < HEAT_BANDS.warm) return 'var(--warning)'
  return 'var(--destructive)'
}
