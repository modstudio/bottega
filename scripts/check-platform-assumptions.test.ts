import { describe, expect, test } from 'bun:test'
import {
  manifestAtBase,
  PLATFORM_ASSUMPTION_DETECTORS,
  PLATFORM_ASSUMPTION_SEARCH_PATTERN,
  type PlatformAssumptionsManifest,
  platformAssumptionFindings,
  platformAssumptionViolations,
} from './check-platform-assumptions.ts'

const emptyManifest: PlatformAssumptionsManifest = { exemptions: {}, baseline: {} }

describe('platform assumptions', () => {
  test('a seeded unguarded brew hint fails', () => {
    const findings = platformAssumptionFindings(
      { 'shared/hint.ts': `throw new Error('run brew install example')` },
      {},
    )
    expect(platformAssumptionViolations(findings, emptyManifest, emptyManifest)).toEqual([
      "shared/hint.ts:1: unguarded macOS-only construct: throw new Error('run brew install example'); add a platform check within 8 lines, or a reasoned entry in scripts/platform-assumptions.json for a file that is macOS-only by design",
    ])
  })

  test('a seeded wrong-platform remedy fails', () => {
    const findings = platformAssumptionFindings(
      { 'orchestrator/src/remedy.ts': `const remedy = 'run ops/install.sh'` },
      {},
    )
    expect(platformAssumptionViolations(findings, emptyManifest, emptyManifest)).toEqual([
      "orchestrator/src/remedy.ts:1: unguarded wrong-platform installer remedy: const remedy = 'run ops/install.sh'; add a platform check within 8 lines, or a reasoned entry in scripts/platform-assumptions.json for a file that is macOS-only by design",
    ])
  })

  test('a seeded unguarded launchd owner command fails', () => {
    const findings = platformAssumptionFindings(
      { 'orchestrator/src/remedy.ts': `const remedy = launchdOwnerCommand('ops')` },
      {},
    )
    expect(platformAssumptionViolations(findings, emptyManifest, emptyManifest)).toEqual([
      "orchestrator/src/remedy.ts:1: unguarded wrong-platform installer remedy: const remedy = launchdOwnerCommand('ops'); add a platform check within 8 lines, or a reasoned entry in scripts/platform-assumptions.json for a file that is macOS-only by design",
    ])
  })

  test('a launchd owner command within eight lines of a platform check passes', () => {
    const source = [
      `if (process.platform === 'darwin') {`,
      ...Array(7).fill(''),
      `const remedy = launchdOwnerCommand('ops')`,
    ].join('\n')
    expect(platformAssumptionFindings({ 'orchestrator/src/remedy.ts': source }, {})).toEqual([])
  })

  test('a nearby platform branch guards a construct but a distant one does not', () => {
    const nearby = [`if (process.platform === 'darwin') {`, ...Array(7).fill(''), 'run launchctl']
    const distant = [`if (process.platform === 'darwin') {`, ...Array(8).fill(''), 'run launchctl']
    expect(platformAssumptionFindings({ 'near.sh': nearby.join('\n') }, {})).toEqual([])
    expect(platformAssumptionFindings({ 'far.sh': distant.join('\n') }, {})).toHaveLength(1)
  })

  test('the baseline can only shrink against its base revision', () => {
    const candidate: PlatformAssumptionsManifest = {
      exemptions: {},
      baseline: { 'shared/hint.ts': { macosConstruct: 2 } },
    }
    const base: PlatformAssumptionsManifest = {
      exemptions: {},
      baseline: { 'shared/hint.ts': { macosConstruct: 1 } },
    }
    expect(platformAssumptionViolations([], candidate, base)).toContain(
      'shared/hint.ts: macosConstruct baseline may only shrink; candidate 2 exceeds base 1',
    )
  })

  test('a stale baseline must be lowered when findings shrink', () => {
    const manifest: PlatformAssumptionsManifest = {
      exemptions: {},
      baseline: { 'shared/hint.ts': { macosConstruct: 2 } },
    }
    const findings = [
      { file: 'shared/hint.ts', line: 1, kind: 'macosConstruct' as const, text: 'x' },
    ]
    expect(platformAssumptionViolations(findings, manifest, manifest)).toContain(
      'shared/hint.ts: macosConstruct baseline shrank from 2 to 1; lower scripts/platform-assumptions.json',
    )
  })

  test('the search pattern admits every detector pattern', () => {
    for (const detector of PLATFORM_ASSUMPTION_DETECTORS) {
      expect(PLATFORM_ASSUMPTION_SEARCH_PATTERN).toContain(detector.source)
    }
  })

  test('an existing base without the manifest has no base manifest', () => {
    expect(manifestAtBase('2633fa6201a48da7f0c8c4a856e7a29ef4d42abf')).toBeNull()
  })

  test('an unresolvable base names how to make it resolvable', () => {
    expect(() => manifestAtBase('0000000000000000000000000000000000000000')).toThrow(
      'git fetch origin main, then rerun with a resolvable --base',
    )
  })

  test('a stale exemption is refused', () => {
    const manifest: PlatformAssumptionsManifest = {
      exemptions: { 'shared/old.ts': 'macOS-only by design' },
      baseline: {},
    }
    expect(platformAssumptionViolations([], manifest, manifest, new Set())).toContain(
      'shared/old.ts: macOS-only exemption is stale; remove it from scripts/platform-assumptions.json',
    )
  })
})
