import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  BottegaCommandIdentity,
  ValidatedArtifactEvidence,
} from './workflow-artifact-evidence.ts'
import { commandExitFloorMet } from './workflow-command-exit-floor.ts'

function exec(
  id: number,
  argv: string[] | null,
  exitCode: number,
  commandIdentity?: BottegaCommandIdentity,
): ValidatedArtifactEvidence {
  return {
    artifact: { ref: `exec:${id}`, exists: true },
    exec: {
      id,
      recordId: `record-${id}`,
      command: argv?.join(' ') ?? '[withheld]',
      argv,
      commandIdentity,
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

test('a passing command followed by a failing run of the same argv leaves the floor unmet', () => {
  expect(met(exec(1, ['bun', 'test'], 0), exec(2, ['bun', 'test'], 1))).toBe(false)
})

test('exit zero companions do not refuse a nonzero expected exit', () => {
  const evidence = { artifacts: [exec(1, ['prepare'], 0), exec(2, ['merge-pr'], 20)] }
  expect(commandExitFloorMet({ expectedExitCode: 20, evidence })).toBe(true)
  expect(
    commandExitFloorMet({
      expectedExitCode: 20,
      evidence: { artifacts: [exec(1, ['prepare'], 0)] },
    }),
  ).toBe(false)
})

test(`registered ${PLATFORM_SLUG} paths and the command name share one latest-run identity`, () => {
  const main = `/main/bin/${PLATFORM_SLUG}`
  const installed = `/installed/${PLATFORM_SLUG}`
  const identity = (resolvedCandidate: string): BottegaCommandIdentity => ({
    resolvedCandidate,
    mainCheckoutExecutable: main,
    installedExecutable: installed,
  })
  expect(
    met(
      exec(1, [main, '--override', 'code', 'pr', 'create'], 1, identity(main)),
      exec(2, [installed, 'pr', 'create'], 1, identity(installed)),
      exec(3, [PLATFORM_SLUG, 'pr', 'create'], 0),
    ),
  ).toBe(true)
})

test('leading override-shaped argv remains part of another program command identity', () => {
  expect(
    met(
      exec(1, ['other', '--override', 'code', 'pr', 'create'], 1),
      exec(2, ['other', 'pr', 'create'], 0),
    ),
  ).toBe(false)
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
