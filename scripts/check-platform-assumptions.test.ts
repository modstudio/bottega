import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import {
  candidateFiles,
  filesWithCoveredTokens,
  manifestAtBase,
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

  test('seeded shell and array cp clone flags include combined short-flag clusters', () => {
    const findings = platformAssumptionFindings(
      {
        'shared/shell.ts': 'cp -c -R source target',
        'shared/shell-cR.ts': 'cp -cR source target',
        'shared/shell-Rc.ts': 'cp -Rc source target',
        'shared/array.ts': "const argv = ['cp', '-c', '-R', source, target]",
        'shared/nested-array.ts': "spawnSync('cp', ['-c', '-R', source, target])",
        'shared/recursive.ts': 'cp -R source target',
        'shared/archive.ts': 'cp -a source target',
        'shared/reflink.ts': 'cp --reflink=auto -R source target',
      },
      {},
    )

    expect(findings.map(({ file, text }) => ({ file, text }))).toEqual([
      { file: 'shared/array.ts', text: "const argv = ['cp', '-c', '-R', source, target]" },
      {
        file: 'shared/nested-array.ts',
        text: "spawnSync('cp', ['-c', '-R', source, target])",
      },
      { file: 'shared/shell-cR.ts', text: 'cp -cR source target' },
      { file: 'shared/shell-Rc.ts', text: 'cp -Rc source target' },
      { file: 'shared/shell.ts', text: 'cp -c -R source target' },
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

  test('file selection uses tracked files without spawning ripgrep', () => {
    const source = readFileSync(new URL('./check-platform-assumptions.ts', import.meta.url), 'utf8')
    expect(source).not.toMatch(/startBoundedSync\(\s*\[\s*['"]rg['"]/)
    expect(candidateFiles()).toContain('scripts/check-platform-assumptions.ts')
  })

  test('the fixed-token prefilter admits every detector sample', () => {
    expect(() => candidateFiles()).not.toThrow()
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

  test('an exemption is stale when its file has no covered token', () => {
    const manifest: PlatformAssumptionsManifest = {
      exemptions: { 'shared/plain.ts': 'macOS-only by design' },
      baseline: {},
    }
    expect(
      platformAssumptionViolations(
        [],
        manifest,
        manifest,
        filesWithCoveredTokens({ 'shared/plain.ts': 'export const plain = true' }),
      ),
    ).toContain(
      'shared/plain.ts: macOS-only exemption is stale; remove it from scripts/platform-assumptions.json',
    )
  })
})
