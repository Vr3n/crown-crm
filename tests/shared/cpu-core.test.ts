import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  analyzeCpuProfile,
  formatCpuListItem,
  formatCpuProfile,
  readCpuProfile,
  readCpuProfiles,
  resolveCpuDir
} from '../../scripts/lib/cpu-core.mjs'

/**
 * The MCP server and the CLI read the same files the Rust recorder writes.
 * These fixtures use the exact body shape from `debug::cpu`, so a rename on
 * the Rust side breaks this test instead of silently emptying the tools.
 */

const APP = 'http://localhost:5173/src/renderer/src/features/items/ItemsPage.tsx'

function callFrame(
  functionName: string,
  url = '',
  lineNumber = 0
): {
  functionName: string
  url: string
  lineNumber: number
  columnNumber: number
  scriptId: string
} {
  return { functionName, url, lineNumber, columnNumber: 0, scriptId: '1' }
}

const PROFILE = {
  nodes: [
    { id: 1, callFrame: callFrame('(root)'), children: [2, 5] },
    { id: 2, callFrame: callFrame('(program)'), children: [3] },
    { id: 3, callFrame: callFrame('renderTable', APP, 10), children: [4] },
    { id: 4, callFrame: callFrame('sortRows', APP, 30), children: [] },
    { id: 5, callFrame: callFrame('(idle)'), children: [] }
  ],
  startTime: 1_000_000,
  endTime: 1_010_000,
  samples: [3, 3, 3, 4, 4, 5, 5, 5, 5, 5],
  timeDeltas: [1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000]
}

function profileBody(
  capturedAt: number,
  durationMs = 10
): {
  kind: string
  capturedAt: number
  durationMs: number
  samplingIntervalUs: number
  profile: typeof PROFILE
} {
  return {
    kind: 'cpu-profile',
    capturedAt,
    durationMs,
    samplingIntervalUs: 1000,
    profile: PROFILE
  }
}

const root = mkdtempSync(join(tmpdir(), 'crown-cpu-core-'))
const cpuDir = resolveCpuDir(root)
mkdirSync(cpuDir, { recursive: true })
writeFileSync(
  join(cpuDir, 'cpu-2026-12-02T10-30-00-000.json'),
  JSON.stringify(profileBody(1_766_000_000_000))
)
writeFileSync(
  join(cpuDir, 'cpu-2026-12-01T09-00-00-000.json'),
  JSON.stringify(profileBody(1_766_000_000_000 - 86_400_000))
)
writeFileSync(join(cpuDir, 'notes.txt'), 'not a profile')

afterAll(() => rmSync(root, { recursive: true, force: true }))

describe('CPU profile store', () => {
  it('lists only profiles, newest first', () => {
    const store = readCpuProfiles(root)

    expect(store.dir).toBe(cpuDir)
    expect(store.files).toHaveLength(2)
    expect(store.profiles.map((entry) => entry.file)).toEqual([
      'cpu-2026-12-02T10-30-00-000.json',
      'cpu-2026-12-01T09-00-00-000.json'
    ])
  })

  it('reads the newest profile by default and by file name', () => {
    expect(readCpuProfile(root, undefined)?.file).toBe('cpu-2026-12-02T10-30-00-000.json')
    expect(readCpuProfile(root, 'newest')?.file).toBe('cpu-2026-12-02T10-30-00-000.json')
    expect(readCpuProfile(root, 'cpu-2026-12-01T09-00-00-000.json')?.file).toBe(
      'cpu-2026-12-01T09-00-00-000.json'
    )
  })

  it('skips a damaged file instead of failing the whole store', () => {
    const broken = join(cpuDir, 'cpu-2026-12-03T00-00-00-000.json')
    writeFileSync(broken, '{ not json')
    try {
      const store = readCpuProfiles(root)
      expect(store.files).toHaveLength(3)
      expect(store.profiles).toHaveLength(2)
      expect(store.skipped).toEqual(['cpu-2026-12-03T00-00-00-000.json'])
    } finally {
      rmSync(broken)
    }
  })
})

describe('CPU profile analysis for agents', () => {
  it('reports self time, categories and the hottest function', () => {
    const analysis = analyzeCpuProfile(PROFILE)

    expect(analysis.durationMs).toBe(10)
    expect(analysis.sampleCount).toBe(10)
    expect(analysis.categories.jsMs).toBe(5)
    expect(analysis.categories.idleMs).toBe(5)
    expect(analysis.top?.name).toBe('renderTable')
    expect(analysis.top?.selfMs).toBe(3)
    expect(analysis.top?.url).toBe('src/renderer/src/features/items/ItemsPage.tsx')
    expect(analysis.top?.line).toBe(11)
  })

  it('clips the analysis to a time window', () => {
    const analysis = analyzeCpuProfile(PROFILE, { fromMs: 3, toMs: 5 })

    expect(analysis.durationMs).toBe(2)
    expect(analysis.categories.jsMs).toBe(2)
    expect(analysis.categories.idleMs).toBe(0)
    expect(analysis.top?.name).toBe('sortRows')
    expect(analysis.window).toEqual({ fromMs: 3, toMs: 5 })
  })

  it('follows the heaviest non-idle stack from the root', () => {
    const analysis = analyzeCpuProfile(PROFILE)

    expect(analysis.hotPath.map((frame) => frame.name)).toEqual([
      '(root)',
      '(program)',
      'renderTable',
      'sortRows'
    ])
  })

  it('formats a report a person or an agent can read', () => {
    const body = profileBody(1_766_000_000_000)
    const target = {
      file: 'cpu-2026-12-02T10-30-00-000.json',
      capturedAt: body.capturedAt,
      durationMs: body.durationMs,
      samplingIntervalUs: body.samplingIntervalUs,
      profile: body.profile
    }
    const report = formatCpuProfile(target, analyzeCpuProfile(target.profile), { limit: 2 })

    expect(report).toContain('Top self time')
    expect(report).toContain('renderTable')
    expect(report).toContain('JavaScript')
    expect(report).toContain('Heaviest stack')
  })

  it('lists a profile with its clock, length and sample count', () => {
    const [entry] = readCpuProfiles(root).profiles
    const line = formatCpuListItem(entry)

    expect(line).toContain(entry.file)
    expect(line).toContain('10 samples')
    expect(line).toContain('10.0ms')
  })
})
