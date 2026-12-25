import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { migratedTestDatabase } from '../database/test-database.fixture.ts'
import {
  closingFlagsForFloor,
  decideFloorSatisfaction,
  type Floor,
  type FloorDecision,
  type FloorSatisfactionInput,
  floorGuidance,
  floorKinds,
  type OpenObligation,
  type ValidatedEvidence,
} from './workflow-floor.ts'
import { applyFloorDecision } from './workflow-floor-apply.ts'
import { floorFromObligationRow } from './workflow-obligation-floor.ts'
import { selfRulingRefusal } from './workflow-self-ruling.ts'

const ID = '00000000-0000-4000-8000-000000000011'
const base: Floor = {
  kind: 'ruling',
  deferrable: false,
  expectedExitCode: 0,
  expectedStatus: 'done',
  requirePullRequest: false,
  operatorRuling: false,
}
const variants: Array<{ name: string; floor: Floor }> = [
  { name: 'agent ruling', floor: base },
  { name: 'operator ruling', floor: { ...base, operatorRuling: true } },
  { name: 'ordinary command', floor: { ...base, kind: 'command-exit' } },
  { name: 'gate command', floor: { ...base, kind: 'command-exit', commandEvidence: 'gate' } },
  {
    name: 'pull-request command',
    floor: { ...base, kind: 'command-exit', commandEvidence: 'pull-request' },
  },
  { name: 'artifact', floor: { ...base, kind: 'recorded-artifact' } },
  {
    name: 'pull-request artifact',
    floor: { ...base, kind: 'recorded-artifact', commandEvidence: 'pull-request' },
  },
  { name: 'tracker', floor: { ...base, kind: 'tracker-transition' } },
]

function decide(
  floors: Floor[],
  evidence: ValidatedEvidence = {},
  extra: Partial<FloorSatisfactionInput> = {},
) {
  return decideFloorSatisfaction({
    floors,
    evidence,
    enforcement: 'floors',
    finishing: false,
    openObligations: [],
    ...extra,
  })
}

function namedFlags(message: string): string[] {
  return [...new Set(message.match(/--(?:artifact|gate|review|ruling|run|task)\b/g) ?? [])]
}

for (const kind of floorKinds.filter((kind) => kind !== 'noted')) {
  test(`an unmet ${kind} floor refusal names a closing remedy`, async () => {
    const floor = { ...base, kind }
    let decision: FloorDecision
    if (kind === 'review-owed') {
      const database = migratedTestDatabase()
      try {
        decision = await applyFloorDecision(
          {
            id: 1,
            record_id: ID,
            project: 'fixture',
            workflow_slug: 'flow',
            mode_slug: 'default',
            workflow_key: 'DEV-2509',
            task_record_id: null,
            args: '{}',
            session_id: 'session',
            created_at: '2026-11-19T00:00:00.000Z',
            ordinal: 0,
            step_slug: 'review',
            state: 'running',
            closed: '[]',
          },
          [floor],
          { slug: 'review', jobs: [] },
          {},
          {
            reviewOwed: () => ({
              action: 'refuse',
              message: `floor review-owed is unmet; ${floorGuidance['review-owed']}`,
            }),
          },
          false,
          database,
        )
      } finally {
        database.close()
      }
    } else {
      decision = decide([floor], { tree: { project: PLATFORM_SLUG, commit: 'abc' } })
    }

    expect(decision.action).toBe('refuse')
    if (decision.action !== 'refuse') return
    expect(decision.message).toContain(kind)
    if (kind === 'review-owed') {
      expect(decision.message).toContain(floorGuidance[kind])
      return
    }
    const closingFlags = namedFlags(closingFlagsForFloor(floor))
    expect(closingFlags.length).toBeGreaterThan(0)
    expect(closingFlags.some((flag) => decision.message.includes(flag))).toBe(true)
  })
}

test('a noted floor is met by the close alone and takes no ruling in its place', () => {
  expect(decide([{ ...base, kind: 'noted' }]).action).toBe('allow')
  expect(selfRulingRefusal('auto', [{ ...base, kind: 'noted' }], 'basis', 1, 'docs')).toContain(
    'has no ruling floor; close it with --note',
  )
})

test('a gate refusal names an existing passing gate without telling the caller to run one', () => {
  const floor = { ...base, kind: 'command-exit' as const, commandEvidence: 'gate' as const }
  const decision = decide([floor], {
    tree: { project: 'fixture', commit: 'abc' },
    passingGateForTree: { number: 17 },
  })
  expect(decision.action).toBe('refuse')
  if (decision.action !== 'refuse') return
  expect(decision.message).toContain('--gate 17')
  expect(decision.message).toContain('passing gate 17 is recorded for fixture commit abc')
  expect(decision.message).not.toContain('gate run')
})

test('a gate refusal tells the caller to run a gate only when none passed', () => {
  const floor = { ...base, kind: 'command-exit' as const, commandEvidence: 'gate' as const }
  const decision = decide([floor], {
    tree: { project: 'fixture', commit: 'abc' },
    passingGateForTree: null,
  })
  expect(decision.action).toBe('refuse')
  if (decision.action !== 'refuse') return
  expect(decision.message).toContain('no passing gate is recorded for fixture commit abc')
  expect(decision.message).toContain('gate run')
  expect(decision.message).toContain('--gate <gate execution id>')
})

test('a gate refusal names the passing gate when the offered gate does not meet the floor', () => {
  const floor = { ...base, kind: 'command-exit' as const, commandEvidence: 'gate' as const }
  const decision = decide([floor], {
    tree: { project: 'fixture', commit: 'abc' },
    gate: { recordId: ID, finished: true, exitCode: 1, project: 'fixture', commit: 'abc' },
    passingGateForTree: { number: 17 },
  })
  expect(decision.action).toBe('refuse')
  if (decision.action !== 'refuse') return
  expect(decision.message).toContain(
    'the offered gate does not meet the floor at fixture commit abc',
  )
  expect(decision.message).toContain('passing gate 17 is recorded for it')
  expect(decision.message).toContain('--gate 17')
})

test('a gate refusal composes with another floor on one line', () => {
  const gateFloor = { ...base, kind: 'command-exit' as const, commandEvidence: 'gate' as const }
  const decision = decide([gateFloor, { ...base, kind: 'recorded-artifact' }], {
    tree: { project: 'fixture', commit: 'abc' },
    passingGateForTree: { number: 17 },
  })
  expect(decision.action).toBe('refuse')
  if (decision.action !== 'refuse') return
  expect(decision.message).not.toContain('\n')
  expect(decision.message).toContain('--gate 17')
  expect(decision.message).toContain('floor recorded-artifact')
})

test('command-exit guidance names exec, gate, and run evidence', () => {
  expect(floorGuidance['command-exit']).toContain('--artifact exec:<id>')
  expect(floorGuidance['command-exit']).toContain('--gate <gate execution id>')
  expect(floorGuidance['command-exit']).toContain('--run <run id>')
})

function evidenceFor(flag: string, floor: Floor): ValidatedEvidence {
  if (flag === '--ruling')
    return floor.operatorRuling
      ? {
          stepQuestion: {
            id: 12,
            state: 'answered-by-operator',
            answeredAt: '2026-11-01T00:00:00.000Z',
            replacement: null,
          },
          ruling: {
            id: 12,
            answered: true,
            answeredByOperator: true,
            boundToCursor: true,
            boundToStep: true,
          },
        }
      : {
          ruling: {
            id: 12,
            answered: true,
            answeredByOperator: false,
            boundToCursor: true,
            boundToStep: true,
          },
        }
  if (flag === '--review')
    return {
      review: {
        recordId: ID,
        number: 12,
        allFindingsDisposed: true,
        allLensesGraded: true,
      },
    }
  if (flag === '--gate')
    return {
      gate: { recordId: ID, finished: true, exitCode: 0, project: PLATFORM_SLUG, commit: 'abc' },
      tree: { project: PLATFORM_SLUG, commit: 'abc' },
    }
  if (flag === '--run') return { run: { id: ID, terminal: true, exitCode: 0 } }
  if (flag === '--task')
    return {
      task: {
        key: 'DEV-2015',
        status: 'done',
        statusCategory: 'done',
        mergedPullRequest: true,
        trackerStates: {},
      },
    }
  if (floor.commandEvidence === 'pull-request') {
    const url = 'https://github.com/acme/app/pull/7'
    if (floor.kind === 'recorded-artifact')
      return {
        artifacts: [
          {
            artifact: { ref: url, exists: true },
            pullRequest: {
              url,
              repository: 'acme/app',
              projectRepository: 'acme/app',
              state: 'OPEN',
              head: 'DEV-2015-work',
              base: 'main',
              cursorBranch: 'DEV-2015-work',
              trunk: 'main',
            },
          },
        ],
      }
    return {
      artifacts: [
        {
          artifact: { ref: `exec:${ID}`, exists: true },
          exec: {
            id: 7,
            recordId: ID,
            command: `${PLATFORM_SLUG} pr create`,
            argv: [PLATFORM_SLUG, 'pr', 'create'],
            exitCode: 0,
            sessionMatches: true,
            sessionAdoptedCursor: false,
            createdAfterStepActivation: true,
            checkoutLocation: 'branch',
            headCommit: 'abc',
            cursorBranch: 'DEV-2015-work',
            output: url,
          },
          pullRequest: {
            url,
            repository: 'acme/app',
            projectRepository: 'acme/app',
            state: 'OPEN',
            head: 'DEV-2015-work',
            base: 'main',
            cursorBranch: 'DEV-2015-work',
            trunk: 'main',
          },
        },
      ],
    }
  }
  if (floor.kind === 'command-exit')
    return {
      artifacts: [
        {
          artifact: { ref: `exec:${ID}`, exists: true },
          exec: {
            id: 7,
            recordId: ID,
            command: 'true',
            argv: ['true'],
            exitCode: 0,
            sessionMatches: true,
            sessionAdoptedCursor: false,
            createdAfterStepActivation: true,
            checkoutLocation: 'branch',
            headCommit: 'abc',
            cursorBranch: 'DEV-2015-work',
            output: '',
          },
        },
      ],
    }
  return { artifacts: [{ artifact: { ref: 'task:DEV-2015', exists: true } }] }
}

function expectNamedFlagsClose(message: string, floor: Floor) {
  const flags = namedFlags(message)
  for (const flag of flags) expect(decide([floor], evidenceFor(flag, floor)).action).toBe('allow')
}

for (const variant of variants) {
  test(`${variant.name} single-floor refusal names only closing evidence`, () => {
    const decision = decide([variant.floor], {
      tree: { project: PLATFORM_SLUG, commit: 'abc' },
    })
    expect(decision.action).toBe('refuse')
    if (decision.action === 'refuse') expectNamedFlagsClose(decision.message, variant.floor)
  })

  test(`${variant.name} paired with an operator ruling names alternatives that close`, () => {
    const operator = { ...base, operatorRuling: true }
    const decision = decide([variant.floor, operator], {
      tree: { project: PLATFORM_SLUG, commit: 'abc' },
    })
    expect(decision.action).toBe('refuse')
    if (decision.action !== 'refuse') return
    expect(decision.message).toContain('any one floor is enough')
    for (const flag of namedFlags(decision.message)) {
      const evidence =
        flag === '--ruling' ? evidenceFor(flag, operator) : evidenceFor(flag, variant.floor)
      expect(decide([variant.floor, operator], evidence).action).toBe('allow')
    }
  })

  test(`${variant.name} self-ruling refusal names only closing evidence`, () => {
    const message = selfRulingRefusal('auto', [variant.floor], 'test basis', 2, 'acceptance')
    if (message) expectNamedFlagsClose(message, variant.floor)
  })

  test(`${variant.name} operator-ruling refusal names only closing alternatives`, () => {
    const operator = { ...base, operatorRuling: true }
    const message = selfRulingRefusal(
      'auto',
      [variant.floor, operator],
      'test basis',
      2,
      'acceptance',
    )
    expect(message).not.toBeNull()
    if (!message) return
    for (const flag of namedFlags(message)) {
      const evidence =
        flag === '--ruling' ? evidenceFor(flag, operator) : evidenceFor(flag, variant.floor)
      expect(decide([variant.floor, operator], evidence).action).toBe('allow')
    }
  })

  test(`${variant.name} --satisfies refusal names only evidence that satisfies`, () => {
    const decision = decide([{ ...base, kind: 'tracker-transition', deferrable: true }], {
      deferReason: 'later',
      satisfy: {
        id: ID,
        found: true,
        open: true,
        abandoned: false,
        cursorMatches: true,
        floor: variant.floor,
      },
    })
    expect(decision.action).toBe('refuse')
    if (decision.action === 'refuse') {
      for (const flag of namedFlags(decision.message)) {
        const evidence = {
          ...evidenceFor(flag, variant.floor),
          satisfy: {
            id: ID,
            found: true,
            open: true,
            abandoned: false,
            cursorMatches: true,
            floor: variant.floor,
          },
        }
        expect(decide([variant.floor], evidence).action).toBe('allow')
      }
    }
  })

  test(`${variant.name} open-obligation refusal uses its reconstructed floor`, () => {
    const row = {
      id: ID,
      floor: variant.floor.kind,
      require_pull_request: variant.floor.requirePullRequest,
      operator_ruling: variant.floor.operatorRuling,
      expected_exit_code: variant.floor.expectedExitCode,
      expected_status: variant.floor.expectedStatus,
      floor_deferrable: variant.floor.deferrable,
      cursor_number: 1,
      cursor_project: 'fixture',
    }
    const obligationFloor = floorFromObligationRow(row)
    const open: OpenObligation = {
      id: ID,
      stepOrdinal: 2,
      stepSlug: 'acceptance',
      floorDefinition: obligationFloor,
    }
    const current: Floor =
      obligationFloor.kind === 'recorded-artifact' ? base : { ...base, kind: 'recorded-artifact' }
    const currentEvidence = evidenceFor(
      current.kind === 'ruling' ? '--ruling' : '--artifact',
      current,
    )
    const decision = decide([current], currentEvidence, {
      finishing: true,
      openObligations: [open],
    })
    expect(decision.action).toBe('refuse')
    if (decision.action !== 'refuse') return
    const flags = namedFlags(decision.message)
    expect(flags.length).toBeGreaterThan(0)
    for (const flag of flags) {
      const evidence = {
        ...evidenceFor(flag, obligationFloor),
        satisfy: {
          id: ID,
          found: true as const,
          open: true,
          abandoned: false,
          cursorMatches: true,
          floor: obligationFloor,
        },
      }
      expect(
        decide([obligationFloor], evidence, {
          finishing: true,
          openObligations: [open],
        }).action,
      ).toBe('allow')
    }
  })
}

test('ordinary multi-floor refusal says any one floor is enough', () => {
  const command = { ...base, kind: 'command-exit' as const }
  const artifact = { ...base, kind: 'recorded-artifact' as const }
  const decision = decide([command, artifact], {
    tree: { project: PLATFORM_SLUG, commit: 'abc' },
  })
  expect(decision.action).toBe('refuse')
  if (decision.action !== 'refuse') return
  expect(decision.message).toContain('any one floor is enough')
  for (const flag of namedFlags(decision.message)) {
    const floor = flag === '--artifact' ? artifact : command
    expect(decide([command, artifact], evidenceFor(flag, floor)).action).toBe('allow')
  }
})
