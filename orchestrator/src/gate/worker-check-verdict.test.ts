import { describe, expect, test } from 'bun:test'
import {
  decideWorkerCheckVerdict,
  type WorkerCheckCandidate,
  workerCheckFailures,
  workerCheckRefusalText,
  workerCheckVerdictLine,
} from './worker-check-verdict.ts'

const head = '1234567890abcdef1234567890abcdef12345678'

function check(overrides: Partial<WorkerCheckCandidate> = {}): WorkerCheckCandidate {
  return {
    number: 41,
    headCommit: head,
    treeId: null,
    exitCode: 0,
    timedOut: false,
    failures: [],
    checkCount: 0,
    uncheckedChecks: [],
    ...overrides,
  }
}

describe('worker check verdict at the reply HEAD', () => {
  test('refuses a done reply when the latest check failed and names each recorded leg tail', () => {
    const verdict = decideWorkerCheckVerdict(
      head,
      null,
      check({
        exitCode: 1,
        failures: [
          { leg: 'orchestrator', tail: ['src/example.test.ts(79,5): error TS2322'] },
          { leg: 'scripts', tail: ['check failed'] },
        ],
      }),
    )

    expect(workerCheckRefusalText(verdict)).toBe(
      [
        'worker check: FAILED at 1234567890ab (gate 41): orchestrator, scripts. A done reply is refused because its recorded worker check failed.',
        'orchestrator:',
        '  src/example.test.ts(79,5): error TS2322',
        'scripts:',
        '  check failed',
        'The reply cannot be done until the worker check passes at this HEAD, or the worker stops and asks.',
      ].join('\n'),
    )
  })

  test('passes a done reply when the check passed', () => {
    const verdict = decideWorkerCheckVerdict(head, null, check())
    expect(workerCheckRefusalText(verdict)).toBeNull()
    expect(verdict.kind).toBe('passed')
  })

  test('a passing check counts and names checks that did not run', () => {
    const verdict = decideWorkerCheckVerdict(
      head,
      null,
      check({
        checkCount: 3,
        uncheckedChecks: [
          { check: 'biome', reason: 'no matching files' },
          { check: 'scripts', reason: 'no matching files' },
        ],
      }),
    )

    expect(workerCheckVerdictLine(verdict)).toBe(
      'worker check: passed at 1234567890ab (gate 41), 2 checks not run: biome, scripts',
    )
  })

  test('a check with rows but no executed check is not a pass', () => {
    const verdict = decideWorkerCheckVerdict(
      head,
      null,
      check({
        checkCount: 2,
        uncheckedChecks: [
          { check: 'biome', reason: 'no matching files' },
          { check: 'scripts', reason: 'no matching files' },
        ],
      }),
    )

    expect(verdict.kind).toBe('incomplete')
    expect(workerCheckVerdictLine(verdict)).toBe(
      'worker check: no checks ran at 1234567890ab (gate 41), 2 checks not run: biome, scripts',
    )
    expect(workerCheckRefusalText(verdict)).toBeNull()
  })

  test('passes with none when the only check is at another HEAD', () => {
    const verdict = decideWorkerCheckVerdict(head, null, check({ headCommit: 'f'.repeat(40) }))
    expect(workerCheckRefusalText(verdict)).toBeNull()
    expect(verdict.kind).toBe('none')
  })

  test('matches a dirty worker check to the checkpointed reply by tree content', () => {
    const tree = 'a'.repeat(40)
    const verdict = decideWorkerCheckVerdict(
      head,
      tree,
      check({
        headCommit: null,
        treeId: tree,
        exitCode: 1,
        failures: [{ leg: 'orchestrator', tail: ['typecheck failed'] }],
      }),
    )
    expect(workerCheckRefusalText(verdict)).toContain('orchestrator')
  })
})

test('failure detail comes from the recorded gate footer for known failing legs', () => {
  expect(
    workerCheckFailures(
      [
        '[orchestrator] failing leg tail (exit 2)',
        '[orchestrator] raw typecheck tail',
        'gate failures:',
        'orchestrator',
        '  src/example.test.ts(79,5): error TS2322',
        'scripts',
        '  scripts/check.ts failed',
        'script "check:worker" exited with code 1',
      ].join('\n'),
      ['orchestrator', 'scripts'],
    ),
  ).toEqual([
    { leg: 'orchestrator', tail: ['[orchestrator] raw typecheck tail'] },
    { leg: 'scripts', tail: ['scripts/check.ts failed'] },
  ])
})
