import { describe, expect, test } from 'bun:test'
import type { SandboxRuntimeConfig } from '../sandbox/sandbox.ts'
import {
  boundedGateOutputTail,
  brokerGateEnvironment,
  changedGateToolingPaths,
  decideArchitectGateOutcome,
  decideArchitectGateTreeId,
  decideBrokerLaunch,
  decideGateCancellation,
  decideGateCheckoutRefusal,
  decideGateExecutionFinalization,
  decideGateHeadCommit,
  decideGateRequest,
  decideGateToolingDiffBase,
  decideGateWait,
  decideWorkerCheckEligibility,
  decideWorkerGateInput,
  formatGateRequestDecision,
  formatGateResult,
  GATE_CLOSE_REASON,
  GATE_COMMAND_TIMEOUT_MS,
  GATE_OUTPUT_TAIL_BYTES,
  GATE_PROVISIONED_BASE_ENV,
  isGateToolingPath,
  parseGateInput,
  RUN_GATE_WAIT_MS,
  resolveGateCommand,
  shapeGateResult,
  workerGateOverlay,
} from './gate-decision.ts'

test('gate input parsing keeps absence distinct from an invalid stored value', () => {
  expect(parseGateInput(undefined)).toBeUndefined()
  expect(parseGateInput('worktree')).toBe('worktree')
  expect(() => parseGateInput('mystery', 'fixture-project')).toThrow(
    'worker gate refused: project "fixture-project" has invalid gateInput "mystery"',
  )
  expect(() => parseGateInput('mystery', 'fixture-project')).toThrow('project set')
})

test('worker gate input follows the declared git view without hiding tracked changes', () => {
  expect(decideWorkerGateInput('committed', false)).toEqual({ kind: 'committed' })
  expect(decideWorkerGateInput('committed', true)).toEqual({
    kind: 'refused',
    reason:
      'worker check refused: this project declares gateInput committed and the worker tree has uncommitted tracked changes; commit your change, then call run_check again',
  })
  expect(decideWorkerGateInput('staged', true)).toEqual({ kind: 'synthetic-index' })
})

test('both writing ACP broker command shapes retain the real writer profile', () => {
  const writer: SandboxRuntimeConfig = {
    network: {
      allowedDomains: ['127.0.0.1:43127'],
      deniedDomains: [],
      allowUnixSockets: [],
      allowLocalBinding: false,
    },
    filesystem: {
      denyRead: [],
      allowWithinDeny: [],
      allowWrite: ['/tree', '/scratch'],
      denyWrite: ['/tree/.git'],
    },
  }
  expect(
    decideBrokerLaunch({ kind: 'srt', profile: writer, temporaryDirectory: '/scratch' }, 'sh', [
      '-c',
      'bun run check',
    ]),
  ).toEqual({
    kind: 'srt',
    profile: writer,
    bin: 'sh',
    argv: ['-c', 'bun run check'],
  })
  expect(
    decideBrokerLaunch({ kind: 'srt', profile: writer, temporaryDirectory: '/scratch' }, 'bun', [
      'test',
      'one.test.ts',
    ]),
  ).toEqual({
    kind: 'srt',
    profile: writer,
    bin: 'bun',
    argv: ['test', 'one.test.ts'],
  })
})

test('broker gate environment adds host paths without exposing secrets and applies overlay last', () => {
  expect(
    brokerGateEnvironment(
      { PATH: '/bin' },
      {
        HOME: '/Users/operator',
        TMPDIR: '/tmp/operator',
        ANTHROPIC_API_KEY: 'secret',
      },
      { HOME: '/sandbox/home', BOTTEGA_RUN_ID: '41', BOTTEGA_GATE_PIDS: '/worker/controlled' },
    ),
  ).toEqual({
    PATH: '/bin',
    HOME: '/sandbox/home',
    TMPDIR: '/tmp/operator',
    BOTTEGA_RUN_ID: '41',
  })
})

test('worker gate overlay exposes the recorded provisioning base and keeps other entries', () => {
  const baseCommit = 'a'.repeat(40)
  expect(workerGateOverlay({ PATH: '/bin', BOTTEGA_RUN_ID: '41' }, baseCommit)).toEqual({
    PATH: '/bin',
    BOTTEGA_RUN_ID: '41',
    [GATE_PROVISIONED_BASE_ENV]: baseCommit,
  })
})

test('synthetic-index gate environment exposes no broker variable', () => {
  expect(
    brokerGateEnvironment(
      { PATH: '/bin', BOTTEGA_RUN_ID: '41' },
      {
        HOME: '/Users/operator',
        TMPDIR: '/tmp/operator',
        BROKER_FAKE_SECRET: 'must-not-cross',
      },
      {
        GIT_INDEX_FILE: '/private/broker/index',
        BOTTEGA_GATE_BASE_COMMIT: 'a'.repeat(40),
      },
    ),
  ).toEqual({
    PATH: '/bin',
    BOTTEGA_RUN_ID: '41',
    HOME: '/Users/operator',
    TMPDIR: '/tmp/operator',
    GIT_INDEX_FILE: '/private/broker/index',
    BOTTEGA_GATE_BASE_COMMIT: 'a'.repeat(40),
  })
})

test('relative gate scripts resolve from the run tree while PATH programs stay registered', () => {
  expect(resolveGateCommand('scripts/gate --plain', '/runs/41/tree')).toBe(
    "'/runs/41/tree/scripts/gate' --plain",
  )
  expect(resolveGateCommand('./scripts/gate', '/runs/41/tree')).toBe("'/runs/41/tree/scripts/gate'")
  expect(resolveGateCommand('bun run check', '/runs/41/tree')).toBe('bun run check')
})

test('broker gate records HEAD only for a clean tree', () => {
  const headCommit = 'a'.repeat(40)
  expect(decideGateHeadCommit({ headCommit, porcelainPaths: [] })).toBe(headCommit)
  expect(decideGateHeadCommit({ headCommit, porcelainPaths: [' M src/app.ts'] })).toBeNull()
  expect(decideGateHeadCommit({ headCommit: '', porcelainPaths: [] })).toBeNull()
})

test.each([
  [
    'clean and unchanged',
    {
      headCommitBefore: 'head-a',
      headCommitAfter: 'head-a',
      treeBefore: null,
      treeAfter: null,
    },
    { commit: 'head-a' },
  ],
  [
    'clean and changed',
    {
      headCommitBefore: 'head-a',
      headCommitAfter: 'head-b',
      treeBefore: null,
      treeAfter: null,
    },
    { commit: null, commitUnknown: 'changed-during' },
  ],
  [
    'dirty and unchanged',
    {
      headCommitBefore: null,
      headCommitAfter: null,
      treeBefore: 'tree-a',
      treeAfter: 'tree-a',
    },
    { commit: null, commitUnknown: 'dirty-before', checkedTree: 'tree-a' },
  ],
  [
    'dirty and changed',
    {
      headCommitBefore: null,
      headCommitAfter: null,
      treeBefore: 'tree-a',
      treeAfter: 'tree-b',
    },
    { commit: null, commitUnknown: 'changed-during' },
  ],
  [
    'dirty with an unavailable snapshot',
    {
      headCommitBefore: null,
      headCommitAfter: null,
      treeBefore: { unavailable: 'git write-tree failed' },
      treeAfter: 'tree-a',
    },
    {
      commit: null,
      commitUnknown: 'dirty-before',
      checkedTree: null,
      treeUnavailable: 'git write-tree failed',
    },
  ],
] as const)('decides architect gate attribution for %s', (_name, input, expected) => {
  expect(decideArchitectGateOutcome(input)).toEqual(expected)
})

test('architect gate tree identity follows the checked content', () => {
  expect(decideArchitectGateTreeId({ commit: 'head-a' }, 'head-tree')).toBe('head-tree')
  expect(
    decideArchitectGateTreeId(
      { commit: null, commitUnknown: 'dirty-before', checkedTree: 'dirty-tree' },
      null,
    ),
  ).toBe('dirty-tree')
  expect(
    decideArchitectGateTreeId({ commit: null, commitUnknown: 'changed-during' }, 'head-tree'),
  ).toBeNull()
})

test('a merge in progress with unmerged paths is refused, naming them', () => {
  expect(
    decideGateCheckoutRefusal({
      presentMarkers: ['MERGE_HEAD'],
      unmergedPaths: ['orchestrator/hooks/orch-heartbeat.sh', 'test_heartbeat_decision.py'],
    }),
  ).toBe(
    'checkout has a merge in progress with unmerged paths: orchestrator/hooks/orch-heartbeat.sh, test_heartbeat_decision.py; finish or abort the operation',
  )
})

test('a rebase in progress is refused', () => {
  expect(decideGateCheckoutRefusal({ presentMarkers: ['rebase-merge'], unmergedPaths: [] })).toBe(
    'checkout has a rebase in progress; finish or abort the operation',
  )
})

test('a leftover REBASE_HEAD over a clean tree is not a rebase in progress', () => {
  expect(
    decideGateCheckoutRefusal({ presentMarkers: ['REBASE_HEAD'], unmergedPaths: [] }),
  ).toBeNull()
})

test('broker tooling compares a rebased worker to the live merge-base, not its recorded base', () => {
  const base = decideGateToolingDiffBase({ recordedBase: 'recorded-base', mergeBase: 'merge-base' })
  expect(base).toBe('merge-base')
  const pathsByBase: Record<string, string[]> = {
    'recorded-base': ['scripts/trunk.ts', 'scripts/worker.ts'],
    'merge-base': ['scripts/worker.ts'],
  }
  expect(
    changedGateToolingPaths({
      diffPaths: pathsByBase[base]!,
      untrackedPaths: [],
      gateCommand: 'scripts/gate',
    }),
  ).toEqual(['scripts/worker.ts'])
  expect(decideGateToolingDiffBase({ recordedBase: 'recorded-base', mergeBase: null })).toBe(
    'recorded-base',
  )
})

test('broker execution finalizes normal and cancelled runs without losing lifecycle evidence', () => {
  expect(
    decideGateExecutionFinalization({
      exitCode: 0,
      timedOut: false,
      cancelledReason: null,
      logCreated: true,
      artifactPath: '/artifacts/gate-7.log',
    }),
  ).toEqual({
    exitCode: 0,
    timedOut: false,
    cancelledReason: null,
    artifactPath: '/artifacts/gate-7.log',
  })
  expect(
    decideGateExecutionFinalization({
      exitCode: -1,
      timedOut: false,
      cancelledReason: GATE_CLOSE_REASON,
      logCreated: false,
      artifactPath: '/artifacts/gate-8.log',
    }),
  ).toEqual({
    exitCode: -1,
    timedOut: false,
    cancelledReason: GATE_CLOSE_REASON,
    artifactPath: null,
  })
})

describe('worker gate eligibility', () => {
  test('requires an authenticated writer with a registered worker check', () => {
    expect(
      decideWorkerCheckEligibility({
        authenticated: true,
        writer: true,
        workerCheck: ' scripts/gate ',
      }),
    ).toEqual({ eligible: true })
    expect(
      decideWorkerCheckEligibility({
        authenticated: true,
        writer: false,
        workerCheck: 'scripts/gate',
      }),
    ).toEqual({ eligible: false, message: 'run_check is available only to a writing worker run.' })
    expect(
      decideWorkerCheckEligibility({ authenticated: true, writer: true, workerCheck: null }),
    ).toEqual({
      eligible: false,
      message: "This run's project has no registered workerCheck, so nothing was run.",
    })
  })
})

test('worker gate requests join, return an undelivered result, or start', () => {
  const join = decideGateRequest({
    execution: { recordId: 'gate-7', number: 7, finished: false },
    resultPending: false,
  })
  expect(join).toEqual({ action: 'join', executionRecordId: 'gate-7', executionNumber: 7 })
  expect(formatGateRequestDecision(join)).toBe(
    'Check execution 7 was already running; this call waited for the same execution.',
  )
  const late = decideGateRequest({
    execution: { recordId: 'gate-8', number: 8, finished: true },
    resultPending: true,
  })
  expect(late).toEqual({ action: 'return', executionRecordId: 'gate-8', executionNumber: 8 })
  expect(formatGateRequestDecision(late)).toBe(
    'Check execution 8 finished after an earlier run_check call stopped waiting; returning that result.',
  )
  expect(
    decideGateRequest({
      execution: { recordId: 'gate-8', number: 8, finished: true },
      resultPending: false,
    }),
  ).toEqual({ action: 'start' })
  expect(decideGateRequest({ execution: null, resultPending: false })).toEqual({ action: 'start' })
})

test('worker gate wait is bounded below the harness and gate command ceilings', () => {
  expect(RUN_GATE_WAIT_MS).toBeLessThan(5 * 60_000)
  expect(RUN_GATE_WAIT_MS).toBeLessThan(GATE_COMMAND_TIMEOUT_MS)
  expect(
    decideGateWait({
      finished: false,
      waitElapsedMs: RUN_GATE_WAIT_MS,
      executionElapsedMs: RUN_GATE_WAIT_MS,
    }),
  ).toEqual({
    wait: false,
    message:
      `The check is still running after ${RUN_GATE_WAIT_MS}ms. ` +
      'Call run_check again to wait for this same execution. ' +
      'Do not report done before you have its result.',
  })
  expect(
    decideGateWait({
      finished: false,
      waitElapsedMs: RUN_GATE_WAIT_MS - 1,
      executionElapsedMs: RUN_GATE_WAIT_MS,
    }),
  ).toEqual({ wait: true })
  expect(
    decideGateWait({
      finished: true,
      waitElapsedMs: RUN_GATE_WAIT_MS,
      executionElapsedMs: RUN_GATE_WAIT_MS,
    }),
  ).toEqual({ wait: false })
})

test('broker close cancels requests before a run ceases to be live', () => {
  expect(decideGateCancellation({ requestsClosed: true, runLive: true })).toBe(GATE_CLOSE_REASON)
  expect(decideGateCancellation({ requestsClosed: false, runLive: false })).toContain(
    'no longer live',
  )
  expect(decideGateCancellation({ requestsClosed: false, runLive: true })).toBeNull()
})

test('gate tooling paths include execution inputs and exclude ordinary source', () => {
  const matches = [
    'package.json',
    'apps/web/package-lock.json',
    'scripts/gate',
    'nested/scripts/release.ts',
    '.githooks/pre-commit',
    'Makefile',
    'ops/docker-compose.dev.yml',
    'compose.test.yaml',
    'eslint.config.ts',
    'biome.jsonc',
    'pyproject.toml',
    '.env.test',
    'tools/custom-gate',
  ]
  for (const path of matches)
    expect(isGateToolingPath(path, 'tools/custom-gate --plain')).toBe(true)
  for (const path of ['src/app.ts', 'nested/eslint.config.ts', 'README.md', 'package.ts']) {
    expect(isGateToolingPath(path, 'tools/custom-gate --plain')).toBe(false)
  }
})

test('declared gate tooling globs replace the scripts rule without weakening universal inputs', () => {
  const gateTooling = ['scripts/check.ts', 'scripts/checks/**']
  for (const path of ['scripts/build-book-demo.ts', 'scripts/verify/book-render.ts']) {
    expect(isGateToolingPath(path, 'bun run check --changed', gateTooling)).toBe(false)
  }
  for (const path of [
    'scripts/check.ts',
    'scripts/checks/changed.ts',
    'bun.lock',
    'package.json',
    '.githooks/pre-commit',
  ]) {
    expect(isGateToolingPath(path, 'bun run check --changed', gateTooling)).toBe(true)
    expect(isGateToolingPath(path, 'bun run check --changed')).toBe(true)
  }
  expect(isGateToolingPath('scripts/build-book-demo.ts', 'bun run check --changed')).toBe(true)
})

test('segnavia fixture reproduction has no changed gate tooling with declared globs', () => {
  expect(
    changedGateToolingPaths({
      diffPaths: [
        'scripts/build-book-demo.ts',
        'scripts/demo-book-basic-fixtures.ts',
        'scripts/fidelity/book-fixtures.ts',
        'scripts/verify/book-render.ts',
      ],
      untrackedPaths: [],
      gateCommand: 'bun run check --changed',
      gateTooling: ['scripts/check.ts', 'scripts/checks/**'],
    }),
  ).toEqual([])
})

test('broker tooling evidence combines, deduplicates, filters, and sorts repository observations', () => {
  expect(
    changedGateToolingPaths({
      diffPaths: ['src/app.ts', 'scripts/gate', 'package.json'],
      untrackedPaths: ['scripts/gate', '.githooks/pre-commit'],
      gateCommand: 'scripts/gate',
    }),
  ).toEqual(['.githooks/pre-commit', 'package.json', 'scripts/gate'])
})

test('gate result bounds the combined output tail and preserves timeout evidence', () => {
  const output = `discarded-${'x'.repeat(GATE_OUTPUT_TAIL_BYTES)}tail`
  const result = shapeGateResult({
    exitCode: -1,
    timedOut: true,
    elapsedMs: 1_200_000,
    output,
    purpose: 'gate',
    outputPath: '/runs/42/scratch/gate-7.log',
    artifactPath: '/runs/42/artifacts/gate-7.log',
  })
  expect(Buffer.byteLength(result.outputTail)).toBeLessThanOrEqual(GATE_OUTPUT_TAIL_BYTES)
  expect(result.outputTail).toBe(boundedGateOutputTail(output))
  expect(result.outputTail.endsWith('tail')).toBe(true)
  expect(result.timedOut).toBe(true)
})

test('passing worker check names and lists every omitted check', () => {
  const formatted = formatGateResult(
    shapeGateResult({
      exitCode: 0,
      timedOut: false,
      elapsedMs: 25,
      output: 'all selected checks passed',
      purpose: 'worker-check',
      checkCount: 3,
      uncheckedChecks: [
        { check: 'typecheck', reason: 'no matching files' },
        { check: 'biome', reason: 'no files to check' },
      ],
    }),
  )

  expect(formatted.split('\n')[0]).toBe('Worker check passed, 2 checks not run')
  expect(formatted).toContain(
    'not run:\n- biome (no files to check)\n- typecheck (no matching files)',
  )
})

test('passing worker check with omissions never formats without the not-run block', () => {
  const formatted = formatGateResult(
    shapeGateResult({
      exitCode: 0,
      timedOut: false,
      elapsedMs: 25,
      output: 'passed',
      purpose: 'worker-check',
      checkCount: 2,
      uncheckedChecks: [{ check: 'biome', reason: 'no files to check' }],
    }),
  )

  expect(formatted).toStartWith('Worker check passed, 1 check not run\n')
  expect(formatted).toContain('not run:\n- biome (no files to check)')
})

test('worker check with only unrun rows says that no checks ran', () => {
  const formatted = formatGateResult(
    shapeGateResult({
      exitCode: 0,
      timedOut: false,
      elapsedMs: 25,
      output: 'passed',
      purpose: 'worker-check',
      checkCount: 2,
      uncheckedChecks: [
        { check: 'biome', reason: 'no files to check' },
        { check: 'typecheck', reason: 'no matching files' },
      ],
    }),
  )

  expect(formatted).toStartWith('Worker check: no checks ran, 2 checks not run\n')
})

test('worker check without omissions and landing gate with omissions retain plain gate output', () => {
  const plain = formatGateResult(
    shapeGateResult({
      exitCode: 0,
      timedOut: false,
      elapsedMs: 25,
      output: 'passed',
      purpose: 'worker-check',
    }),
  )
  const landing = formatGateResult(
    shapeGateResult({
      exitCode: 0,
      timedOut: false,
      elapsedMs: 25,
      output: 'passed',
      purpose: 'gate',
      uncheckedChecks: [{ check: 'biome', reason: 'no files to check' }],
    }),
  )

  expect(plain).toBe(landing)
  expect(plain).toStartWith('Gate exit code: 0\n')
  expect(plain).not.toContain('not run:')
})
