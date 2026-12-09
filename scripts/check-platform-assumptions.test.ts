import { describe, expect, test } from 'bun:test'
import {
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
      "shared/hint.ts:1: unguarded macOS-only construct: throw new Error('run brew install example')",
    ])
  })

  test('a seeded wrong-platform remedy fails', () => {
    const findings = platformAssumptionFindings(
      { 'orchestrator/src/remedy.ts': `const remedy = 'run ops/install.sh'` },
      {},
    )
    expect(platformAssumptionViolations(findings, emptyManifest, emptyManifest)).toEqual([
      "orchestrator/src/remedy.ts:1: unguarded wrong-platform installer remedy: const remedy = 'run ops/install.sh'",
    ])
  })

  test('a seeded unguarded launchd owner command fails', () => {
    const findings = platformAssumptionFindings(
      { 'orchestrator/src/remedy.ts': `const remedy = launchdOwnerCommand('ops')` },
      {},
    )
    expect(platformAssumptionViolations(findings, emptyManifest, emptyManifest)).toEqual([
      "orchestrator/src/remedy.ts:1: unguarded wrong-platform installer remedy: const remedy = launchdOwnerCommand('ops')",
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
})
