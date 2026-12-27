import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { ValidatedArtifactEvidence } from './workflow-artifact-evidence.ts'
import { commandExitFloorMet } from './workflow-command-exit-floor.ts'

function exec(id: number, argv: string[] | null, exitCode: number): ValidatedArtifactEvidence {
  return {
    artifact: { ref: `exec:${id}`, exists: true },
    exec: {
      id,
      recordId: `record-${id}`,
      command: argv?.join(' ') ?? '[withheld]',
      argv,
      exitCode,
      sessionMatches: true,
      sessionAdoptedCursor: false,
      createdAfterStepActivation: true,
      checkoutLocation: 'branch',
      headCommit: 'abc',
      cursorBranch: 'DEV-3041-work',
      output: '',
    },
  }
}

const met = (...artifacts: ValidatedArtifactEvidence[]) =>
  commandExitFloorMet({ expectedExitCode: 0, evidence: { artifacts } })

test('a passing command cited with a different failed command leaves the floor unmet', () => {
  expect(met(exec(1, ['bun', 'test'], 0), exec(2, ['bun', 'run', 'check'], 1))).toBe(false)
})

test('a failed command followed by a passing run of the same argv meets the floor', () => {
  expect(met(exec(1, ['bun', 'test'], 1), exec(2, ['bun', 'test'], 0))).toBe(true)
})

test('leading override entry flags do not make a rerun a different command', () => {
  expect(
    met(
      exec(1, [PLATFORM_SLUG, 'pr', 'merge', '12'], 1),
      exec(2, [PLATFORM_SLUG, '--override', 'pr.code', '--reason=ruled', 'pr', 'merge', '12'], 0),
    ),
  ).toBe(true)
})

test('a command with withheld argv cannot pass a different failed command', () => {
  expect(met(exec(1, null, 1), exec(2, null, 0))).toBe(false)
})
