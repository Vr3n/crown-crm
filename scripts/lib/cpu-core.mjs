/**
 * Read and analyse the CPU profiles the debugger writes.
 *
 * The data-flow traces answer "what crossed a boundary". A CPU profile answers
 * "what was the main thread doing" for work that never crossed one: rendering,
 * layout, paint and plain JavaScript. This module is the read side of the
 * profiler for agents and the terminal, mirroring `src/renderer/src/debug/cpu.ts`.
 *
 * A profile file is written by `debug::cpu` on Stop, in `<logs>/cpu`. Its shape:
 *
 *   { kind: "cpu-profile", capturedAt, durationMs, samplingIntervalUs, profile }
 *
 * `profile` is the raw Chrome DevTools `Profiler.Profile`: a call tree plus
 * samples and the time between them.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { formatClock, formatMs } from './debug-core.mjs'

/** Kept in step with `KEEP_PROFILES` in `src-tauri/src/debug/cpu.rs`. */
export const MAX_CPU_PROFILES = 12

export function isCpuFileName(name) {
  return /^cpu-.*\.json$/i.test(name)
}

export function resolveCpuDir(traceDir) {
  return resolve(traceDir, 'cpu')
}

function parseProfile(path) {
  const body = JSON.parse(readFileSync(path, 'utf8'))
  if (!body || body.kind !== 'cpu-profile' || !body.profile) {
    throw new Error(`${path} is not a CPU profile written by the debugger.`)
  }
  return {
    file: path.split(/[\\/]/).pop(),
    path,
    capturedAt: Number(body.capturedAt) || 0,
    durationMs: Number(body.durationMs) || 0,
    samplingIntervalUs: Number(body.samplingIntervalUs) || 0,
    profile: body.profile
  }
}

/**
 * Every readable profile in `<logs>/cpu`, newest first.
 *
 * A profile that was still being written, or one edited by hand, is skipped
 * rather than making the whole tool unusable.
 */
export function readCpuProfiles(traceDir) {
  const dir = resolveCpuDir(traceDir)
  const skipped = []
  if (!existsSync(dir)) return { dir, files: [], profiles: [], skipped }

  const files = readdirSync(dir)
    .filter(isCpuFileName)
    .sort()
    .reverse()
  const profiles = []
  for (const name of files) {
    try {
      profiles.push(parseProfile(join(dir, name)))
    } catch {
      skipped.push(name)
    }
  }
  profiles.sort((a, b) => b.capturedAt - a.capturedAt || b.file.localeCompare(a.file))
  return { dir, files, profiles, skipped }
}

/** A profile by bare file name, or an absolute path. `newest` is the default. */
export function readCpuProfile(traceDir, file) {
  if (!file || file === 'newest') {
    return readCpuProfiles(traceDir).profiles[0] ?? null
  }
  if (file.includes('/') || file.includes('\\')) return parseProfile(resolve(file))
  return parseProfile(join(resolveCpuDir(traceDir), file.endsWith('.json') ? file : `${file}.json`))
}

export function classifyFrame(frame) {
  const name = frame?.functionName ?? ''
  if (name === '(idle)') return 'idle'
  if (name === '(garbage collector)') return 'gc'
  if (name === '(program)') return 'native'
  if (name === '(root)' || name === '(unknown)') return 'other'
  if (frame?.url) return 'js'
  if (name.startsWith('(')) return 'other'
  return 'native'
}

export function frameName(frame) {
  const name = String(frame?.functionName ?? '').trim()
  if (!name) return '(anonymous)'
  if (name === '(anonymous)') return '<anonymous>'
  return name
}

export function shortUrl(url) {
  if (!url) return ''
  let out = String(url).replace(/^https?:\/\/[^/]+\//, '').replace(/^webpack:\/\//, '')
  out = out.split('?')[0]
  if (out.startsWith('/')) out = out.slice(1)
  return out
}

export function functionKey(frame) {
  return `${frame?.functionName ?? ''}\u0000${frame?.url ?? ''}\u0000${frame?.lineNumber ?? -1}`
}

function lineOf(frame) {
  return Number(frame?.lineNumber) >= 0 ? Number(frame.lineNumber) + 1 : 0
}

const CATEGORY_KEYS = ['js', 'native', 'gc', 'idle', 'other']

function emptyCategories() {
  return { jsMs: 0, nativeMs: 0, gcMs: 0, idleMs: 0, otherMs: 0 }
}

function addCategory(categories, category, ms) {
  if (category === 'js') categories.jsMs += ms
  else if (category === 'native') categories.nativeMs += ms
  else if (category === 'gc') categories.gcMs += ms
  else if (category === 'idle') categories.idleMs += ms
  else categories.otherMs += ms
}

/**
 * Turn a raw profile into self time, total time and the category split.
 *
 * `fromMs` and `toMs` clip the recording to a window, which is how an agent
 * asks "what was running during the 405ms block" rather than "what was running
 * for the whole five seconds". A sample contributes only the part that overlaps.
 */
export function analyzeCpuProfile(profile, options = {}) {
  const nodes = Array.isArray(profile?.nodes) ? profile.nodes : []
  const samples = Array.isArray(profile?.samples) ? profile.samples : []
  const deltas = Array.isArray(profile?.timeDeltas) ? profile.timeDeltas : []
  const fromMs = Number.isFinite(options.fromMs) ? Math.max(0, options.fromMs) : 0
  const toMs = Number.isFinite(options.toMs) ? options.toMs : Infinity
  const count = Math.min(samples.length, deltas.length)

  const byId = new Map(nodes.map((node) => [node.id, node]))
  const selfByNode = new Map()
  const samplesByNode = new Map()
  let cursor = 0
  let recordedMs = 0

  for (let index = 0; index < count; index += 1) {
    const durationMs = deltas[index] / 1000
    if (!(durationMs > 0)) continue
    const start = cursor
    const end = cursor + durationMs
    cursor = end

    if (end <= fromMs || start >= toMs) continue
    const overlap = Math.min(end, toMs) - Math.max(start, fromMs)
    if (!(overlap > 0)) continue

    const nodeId = samples[index]
    selfByNode.set(nodeId, (selfByNode.get(nodeId) ?? 0) + overlap)
    samplesByNode.set(nodeId, (samplesByNode.get(nodeId) ?? 0) + 1)
    recordedMs += overlap
  }

  const totalByNode = new Map()
  const visiting = new Set()
  const totalOf = (id) => {
    const cached = totalByNode.get(id)
    if (cached !== undefined) return cached
    if (visiting.has(id)) return selfByNode.get(id) ?? 0
    visiting.add(id)
    let total = selfByNode.get(id) ?? 0
    for (const child of byId.get(id)?.children ?? []) total += totalOf(child)
    visiting.delete(id)
    totalByNode.set(id, total)
    return total
  }
  for (const node of nodes) totalOf(node.id)

  const categories = emptyCategories()
  const rowsByKey = new Map()

  for (const node of nodes) {
    const selfMs = selfByNode.get(node.id) ?? 0
    const totalMs = totalByNode.get(node.id) ?? 0
    const sampleCount = samplesByNode.get(node.id) ?? 0
    const category = classifyFrame(node.callFrame)

    if (selfMs > 0) addCategory(categories, category, selfMs)
    if (node.callFrame?.functionName === '(root)' || category === 'idle') continue
    if (selfMs === 0 && sampleCount === 0) continue

    const key = functionKey(node.callFrame)
    const existing = rowsByKey.get(key)
    if (existing) {
      existing.selfMs += selfMs
      existing.totalMs += totalMs
      existing.sampleCount += sampleCount
    } else {
      rowsByKey.set(key, {
        key,
        name: frameName(node.callFrame),
        url: shortUrl(node.callFrame.url),
        line: lineOf(node.callFrame),
        category,
        selfMs,
        totalMs,
        sampleCount
      })
    }
  }

  const rows = [...rowsByKey.values()].sort((a, b) => b.selfMs - a.selfMs)
  const durationMs = recordedMs

  return {
    durationMs,
    sampleCount: count,
    window: Number.isFinite(toMs) || fromMs > 0 ? { fromMs, toMs: Number.isFinite(toMs) ? toMs : null } : null,
    categories,
    rows,
    top: rows[0] ?? null,
    hotPath: heaviestPath(nodes, byId, totalByNode, selfByNode)
  }
}

/** Follow the heaviest child from the root, skipping idle, to the leaf. */
function heaviestPath(nodes, byId, totalByNode, selfByNode) {
  if (nodes.length === 0) return []
  const root = nodes.find((node) => node.callFrame?.functionName === '(root)') ?? nodes[0]
  const path = []
  const seen = new Set()
  let current = root

  while (current && !seen.has(current.id)) {
    seen.add(current.id)
    path.push({
      name: frameName(current.callFrame),
      url: shortUrl(current.callFrame.url),
      line: lineOf(current.callFrame),
      category: classifyFrame(current.callFrame),
      selfMs: selfByNode.get(current.id) ?? 0,
      totalMs: totalByNode.get(current.id) ?? 0
    })
    const children = (current.children ?? [])
      .map((id) => byId.get(id))
      .filter(Boolean)
      .filter((child) => (totalByNode.get(child.id) ?? 0) > 0)
      .filter((child) => classifyFrame(child.callFrame) !== 'idle')
      .sort((a, b) => (totalByNode.get(b.id) ?? 0) - (totalByNode.get(a.id) ?? 0))
    current = children[0]
  }
  return path
}

function percentOf(part, total) {
  if (!(total > 0)) return '0%'
  const value = (part / total) * 100
  return value >= 10 ? `${Math.round(value)}%` : `${value.toFixed(1)}%`
}

export function formatCpuCategories(analysis) {
  const total = analysis.durationMs
  return CATEGORY_KEYS.filter((key) => analysis.categories[`${key}Ms`] > 0)
    .map((key) => {
      const label = {
        js: 'JavaScript',
        native: 'Native',
        gc: 'GC',
        idle: 'Idle',
        other: 'Other'
      }[key]
      const ms = analysis.categories[`${key}Ms`]
      return `${label} ${formatMs(ms)} ${percentOf(ms, total)}`
    })
    .join(' · ')
}

function rowLine(row, analysis, index) {
  const prefix = `${String(index + 1).padStart(2)}.`
  const duration = formatMs(row.selfMs).padStart(9)
  const share = percentOf(row.selfMs, analysis.durationMs).padStart(6)
  const location = row.url ? `${row.url}${row.line ? `:${row.line}` : ''}` : row.category
  return `${prefix} ${duration}  ${share}  ${row.name}  ${location}`
}

export function formatCpuRows(rows, analysis) {
  return rows.map((row, index) => rowLine(row, analysis, index)).join('\n')
}

export function formatCpuProfile(meta, analysis, options = {}) {
  const limit = Number(options.limit ?? 25)
  const lines = []
  const samples = `${analysis.sampleCount.toLocaleString()} sample${
    analysis.sampleCount === 1 ? '' : 's'
  }`
  const interval = meta.samplingIntervalUs ? ` @ ${formatMs(meta.samplingIntervalUs / 1000)}` : ''
  lines.push(
    `${meta.file} · ${formatClock(meta.capturedAt)} · ${formatMs(analysis.durationMs)} · ${samples}${interval}`
  )
  if (analysis.window) {
    lines.push(
      `window ${formatMs(analysis.window.fromMs)} → ${
        analysis.window.toMs === null ? 'end' : formatMs(analysis.window.toMs)
      }`
    )
  }
  lines.push(formatCpuCategories(analysis))
  lines.push('')
  lines.push('Top self time')
  lines.push(formatCpuRows(analysis.rows.slice(0, limit), analysis))
  if (analysis.rows.length > limit) {
    lines.push(`… ${analysis.rows.length - limit} more functions. Raise limit or narrow the window.`)
  }
  if (analysis.hotPath.length > 0) {
    lines.push('')
    lines.push('Heaviest stack (total time, root first)')
    for (const [depth, frame] of analysis.hotPath.entries()) {
      const location = frame.url ? `  ${frame.url}${frame.line ? `:${frame.line}` : ''}` : ''
      lines.push(`${'  '.repeat(depth)}${frame.name} ${formatMs(frame.totalMs)}${location}`)
    }
  }
  lines.push('')
  lines.push(
    'Self time is time with the function on top of the stack. Total time includes what it called. ' +
      'Native is the browser itself (style, layout, paint); it is real main-thread cost, not overhead.'
  )
  return lines.join('\n')
}

export function formatCpuListItem(profile) {
  const samples = (profile.profile.samples?.length ?? 0).toLocaleString().padStart(8)
  return `${formatClock(profile.capturedAt)}  ${formatMs(profile.durationMs).padStart(
    9
  )}  ${samples} samples  ${profile.file}`
}

export function cpuProfileSummary(profile) {
  return {
    file: profile.file,
    capturedAt: profile.capturedAt,
    durationMs: profile.durationMs,
    samplingIntervalUs: profile.samplingIntervalUs,
    sampleCount: profile.profile.samples?.length ?? 0
  }
}
