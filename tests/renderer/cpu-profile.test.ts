import { describe, expect, it } from 'vitest'
import {
  analyzeProfile,
  categoryOf,
  categoryShare,
  functionKey,
  shortUrl,
  type CpuNode,
  type CpuProfile
} from '@/debug/cpu'

/**
 * The profile analysis is the only thing standing between a raw CDP payload
 * and a flame chart. It is pure, so these tests use hand-built profiles with
 * known samples instead of trying to drive a real webview.
 */

const APP = 'http://localhost:5173/src/renderer/src/features/items/ItemsPage.tsx'

function callFrame(
  functionName: string,
  url = '',
  lineNumber = 0
): CpuNode['callFrame'] {
  return { functionName, url, lineNumber, columnNumber: 0, scriptId: '1' }
}

function node(
  id: number,
  functionName: string,
  children: number[] = [],
  url = '',
  lineNumber = 0
): CpuNode {
  return { id, callFrame: callFrame(functionName, url, lineNumber), children }
}

function profileFixture(): CpuProfile {
  return {
    nodes: [
      node(1, '(root)', [2, 5]),
      node(2, '(program)', [3]),
      node(3, 'renderTable', [4], APP, 10),
      node(4, 'sortRows', [], APP, 30),
      node(5, '(idle)', [])
    ],
    startTime: 1_000_000,
    endTime: 1_010_000,
    samples: [3, 3, 3, 4, 4, 5, 5, 5, 5, 5],
    timeDeltas: [1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000]
  }
}

describe('CPU profile analysis', () => {
  it('measures the recorded time and the maximum stack depth', () => {
    const analysis = analyzeProfile(profileFixture())

    expect(analysis.durationMs).toBe(10)
    expect(analysis.sampleCount).toBe(10)
    expect(analysis.maxDepth).toBe(4)
    expect(analysis.truncated).toBe(false)
  })

  it('splits self time by category and names the hottest function', () => {
    const analysis = analyzeProfile(profileFixture())

    expect(analysis.categories.jsMs).toBe(5)
    expect(analysis.categories.idleMs).toBe(5)
    expect(analysis.categories.nativeMs).toBe(0)
    expect(analysis.top?.name).toBe('renderTable')
    expect(analysis.top?.selfMs).toBe(3)
  })

  it('reconstructs the stack from samples, merging contiguous runs', () => {
    const analysis = analyzeProfile(profileFixture())

    const root = analysis.frames.filter((frame) => frame.nodeId === 1)
    const program = analysis.frames.filter((frame) => frame.nodeId === 2)
    const render = analysis.frames.find((frame) => frame.nodeId === 3)
    const sort = analysis.frames.find((frame) => frame.nodeId === 4)
    const idle = analysis.frames.find((frame) => frame.nodeId === 5)

    // The root spans the whole recording as one rectangle.
    expect(root).toHaveLength(1)
    expect(root[0].startMs).toBe(0)
    expect(root[0].durationMs).toBe(10)

    // Work stops at 5ms; idle takes over from there.
    expect(program).toHaveLength(1)
    expect(program[0].durationMs).toBe(5)
    expect(render?.startMs).toBe(0)
    expect(render?.durationMs).toBe(5)
    expect(sort?.startMs).toBe(3)
    expect(sort?.durationMs).toBe(2)
    expect(sort?.depth).toBe(3)
    expect(idle?.startMs).toBe(5)
    expect(idle?.durationMs).toBe(5)
  })

  it('keeps the stack, function and source of a frame', () => {
    const analysis = analyzeProfile(profileFixture())
    const sort = analysis.frames.find((frame) => frame.nodeId === 4)

    expect(sort?.name).toBe('sortRows')
    expect(sort?.url).toBe('src/renderer/src/features/items/ItemsPage.tsx')
    expect(sort?.line).toBe(31)
    expect(sort?.category).toBe('js')
    expect(sort?.key).toBe(functionKey(callFrame('sortRows', APP, 30)))
  })

  it('aggregates the same function across call sites', () => {
    const profile: CpuProfile = {
      nodes: [
        node(1, '(root)', [2, 3]),
        node(2, '(program)', [4]),
        node(3, '(program)', [5]),
        node(4, 'helper', [], APP, 50),
        node(5, 'helper', [], APP, 50)
      ],
      startTime: 0,
      endTime: 3_000,
      samples: [4, 5, 5],
      timeDeltas: [1000, 1000, 1000]
    }

    const analysis = analyzeProfile(profile)
    const helper = analysis.rows.find((row) => row.name === 'helper')

    expect(helper?.selfMs).toBe(3)
    expect(helper?.totalMs).toBe(3)
    expect(helper?.sampleCount).toBe(3)
  })

  it('turns an empty or sample-less profile into an empty analysis', () => {
    expect(analyzeProfile(null).frames).toEqual([])
    expect(analyzeProfile({ nodes: [], startTime: 0, endTime: 0 }).rows).toEqual([])

    const noSamples = analyzeProfile({
      nodes: [node(1, '(root)', [])],
      startTime: 0,
      endTime: 5_000
    })
    expect(noSamples.durationMs).toBe(5)
    expect(noSamples.sampleCount).toBe(0)
  })

  it('survives a malformed parent cycle instead of hanging', () => {
    const cyclic: CpuProfile = {
      nodes: [node(1, '(root)', [2]), node(2, 'loop', [1])],
      startTime: 0,
      endTime: 1_000,
      samples: [2],
      timeDeltas: [1000]
    }

    const analysis = analyzeProfile(cyclic)

    expect(analysis.frames.length).toBeGreaterThan(0)
    expect(analysis.durationMs).toBe(1)
  })

  it('ignores a sample that points at a node the profile does not contain', () => {
    const analysis = analyzeProfile({
      nodes: [node(1, '(root)', [])],
      startTime: 0,
      endTime: 2_000,
      samples: [99, 99],
      timeDeltas: [1000, 1000]
    })

    expect(analysis.frames).toEqual([])
    expect(analysis.rows).toEqual([])
  })
})

describe('frame classification', () => {
  it('separates JavaScript, native work, GC, idle and the roots', () => {
    expect(categoryOf(callFrame('renderTable', APP, 1))).toBe('js')
    expect(categoryOf(callFrame('(program)'))).toBe('native')
    expect(categoryOf(callFrame('Array.prototype.map'))).toBe('native')
    expect(categoryOf(callFrame('(garbage collector)'))).toBe('gc')
    expect(categoryOf(callFrame('(idle)'))).toBe('idle')
    expect(categoryOf(callFrame('(root)'))).toBe('other')
    expect(categoryOf(callFrame('(anonymous)'))).toBe('other')
  })

  it('strips the origin and cache-busting query from a script URL', () => {
    expect(shortUrl('http://localhost:5173/src/renderer/src/App.tsx?t=1733')).toBe(
      'src/renderer/src/App.tsx'
    )
    expect(shortUrl('https://example.com/assets/app.js')).toBe('assets/app.js')
    expect(shortUrl('')).toBe('')
  })

  it('shares add up to the recorded time', () => {
    const analysis = analyzeProfile(profileFixture())
    const total = categoryShare(analysis).reduce((sum, part) => sum + part.share, 0)

    expect(total).toBeCloseTo(1, 6)
    expect(categoryShare(analysis).map((part) => part.category)).toEqual(['js', 'idle'])
  })
})
