import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { resolveTrackerAgentActions, TRACKER_PROTOCOLS } from '../../../shared/tracker-actions.ts'
import { applyMigrations } from '../database/migrations.ts'
import { testDatabaseFixture } from '../database/test-database.fixture.ts'
import {
  CatalogueProductionReferenceRefusal,
  compatibleCatalogueStep,
  productionStepCatalogue,
  promoteStepCatalogueLocal,
  setStepCatalogueLocal,
  showStepCatalogue,
  validateStepCatalogue,
} from './step-catalogue.ts'
import { seedWorkflows } from './workflow-seeds.ts'
import { installWorkflowStoreFixture } from './workflow-store.fixture.ts'
import { promoteWorkflowLocal, setWorkflowLocal } from './workflows.ts'

const step = {
  slug: 'design',
  title: 'Design',
  body: 'Design it.',
  floor: ['ruling'],
  jobs: [],
  actions: [],
  lifecycle: 'plan',
  step: 'design',
  autonomy: 'ask',
  needs: [],
}

const workflowDatabase = testDatabaseFixture((database) => {
  seedWorkflows(database)
  installWorkflowStoreFixture(database)
})

test('workflow step tracker actions exist in every tracker protocol (mutation: drop document-update from one protocol)', () => {
  const stepsFolder = resolve(import.meta.dir, '../../../.agents/workflow-steps')
  const missing: string[] = []

  for (const file of readdirSync(stepsFolder)
    .filter((name) => name.endsWith('.md'))
    .sort()) {
    const body = readFileSync(join(stepsFolder, file), 'utf8')
    const actions = new Set(
      [...body.matchAll(/\{\{tracker\.actions\.([a-z-]+)\}\}/g)].map((match) => match[1]!),
    )
    for (const action of actions) {
      for (const protocol of TRACKER_PROTOCOLS) {
        if (!Object.hasOwn(resolveTrackerAgentActions(protocol), action)) {
          missing.push(
            `step "${basename(file, '.md')}" names tracker action "${action}" missing from protocol "${protocol}"`,
          )
        }
      }
    }
  }

  expect(missing).toEqual([])
})

test('new catalogue versions require a stage and reject legacy proof names', () => {
  expect(validateStepCatalogue({ steps: [step] })).toContain(
    'step "design" has invalid or missing stage "undefined"',
  )
  expect(
    validateStepCatalogue({ steps: [{ ...step, stage: 'plan', floor: ['human-ruling'] }] }),
  ).toContain('step "design" has invalid floor kind "human-ruling"')
})

test('catalogue lifecycle bindings are required and validate their closed sub-step sets', () => {
  const staged = { ...step, stage: 'plan' as const }
  expect(
    validateStepCatalogue({
      steps: [{ ...staged, lifecycle: undefined, step: undefined }],
    }),
  ).toContain(
    'step "design" is missing lifecycle; set lifecycle to one of explore | open | plan | provision | implement | review | gate | pull request | land | release | update | clean | close',
  )
  expect(validateStepCatalogue({ steps: [{ ...staged, lifecycle: 'docs' }] })).toContain(
    'step "design" has unknown lifecycle "docs"; set lifecycle to one of explore | open | plan | provision | implement | review | gate | pull request | land | release | update | clean | close',
  )
  expect(
    validateStepCatalogue({ steps: [{ ...staged, lifecycle: 'plan', step: 'lenses' }] }),
  ).toContain(
    'step "design" has unknown plan step "lenses"; set step to one of requirements | research | design | signoff',
  )
  expect(
    validateStepCatalogue({ steps: [{ ...staged, lifecycle: 'implement', step: 'design' }] }),
  ).toContain(
    'step "design" declares step "design" without lifecycle plan or review; remove step or set lifecycle to plan or review',
  )
  expect(
    validateStepCatalogue({ steps: [{ ...staged, lifecycle: 'review', step: undefined }] }),
  ).toContain(
    'step "design" with lifecycle review requires step; set step to one of lenses | triage | apply | record',
  )
})

test('close instructions name the cursor task with the key placeholder', () => {
  const staged = { ...step, stage: 'plan' as const, floor: ['recorded-artifact'] }
  expect(
    validateStepCatalogue({
      steps: [{ ...staged, body: 'Close this step with `--artifact task:<KEY>`.' }],
    }),
  ).toContain(
    'step "design" close instruction names task "<KEY>"; name the cursor task with {{key}}',
  )
  expect(
    validateStepCatalogue({
      steps: [{ ...staged, body: 'Close this step with `--artifact task:{{key}}`.' }],
    }),
  ).toEqual([])
})

test('expectedStatus accepts one string or a non-empty string list', () => {
  const staged = { ...step, stage: 'plan' as const }
  expect(validateStepCatalogue({ steps: [{ ...staged, expectedStatus: 'active' }] })).toEqual([])
  expect(
    validateStepCatalogue({ steps: [{ ...staged, expectedStatus: ['waiting', 'reviewing'] }] }),
  ).toEqual([])
  for (const expectedStatus of [[], ['', 'reviewing'], ['waiting', 4]] as unknown[]) {
    expect(validateStepCatalogue({ steps: [{ ...staged, expectedStatus }] as never })).toContain(
      'step "design" expectedStatus must be a non-empty string or string list',
    )
  }
})

test('sections requires a non-empty string list and cannot defer recorded-artifact', () => {
  const staged = { ...step, stage: 'plan' as const, floor: ['recorded-artifact'] }
  expect(validateStepCatalogue({ steps: [{ ...staged, sections: ['Conformance'] }] })).toEqual([])
  for (const sections of [[], 'Conformance'] as unknown[]) {
    expect(validateStepCatalogue({ steps: [{ ...staged, sections }] })).toContain(
      'step "design" sections must be a non-empty array of non-empty strings',
    )
  }
  expect(
    validateStepCatalogue({
      steps: [
        {
          ...staged,
          sections: ['Conformance'],
          deferrable: ['recorded-artifact'],
        },
      ],
    }),
  ).toContain(
    'step "design" sections cannot be used with recorded-artifact in deferrable; remove recorded-artifact from deferrable',
  )
})

test('outcomes are unique non-empty slugs', () => {
  const staged = { ...step, stage: 'plan' as const }
  expect(
    validateStepCatalogue({ steps: [{ ...staged, outcomes: ['needed', 'not-needed'] }] }),
  ).toEqual([])
  expect(validateStepCatalogue({ steps: [{ ...staged, outcomes: [] }] })).toContain(
    'step "design" outcomes must be a non-empty array',
  )
  expect(validateStepCatalogue({ steps: [{ ...staged, outcomes: ['Not Valid'] }] })).toContain(
    'step "design" outcomes must be well-formed slugs',
  )
  expect(
    validateStepCatalogue({ steps: [{ ...staged, outcomes: ['needed', 'needed'] }] }),
  ).toContain('step "design" outcomes must be unique')
})

test('expectedExitCodes maps declared outcomes to non-negative integer exits', () => {
  const staged = {
    ...step,
    stage: 'ship' as const,
    floor: ['command-exit'],
    outcomes: ['merged', 'merged-with-residue'],
  }
  expect(
    validateStepCatalogue({
      steps: [{ ...staged, expectedExitCodes: { merged: 0, 'merged-with-residue': 20 } }],
    }),
  ).toEqual([])
  expect(
    validateStepCatalogue({ steps: [{ ...staged, expectedExitCodes: { unknown: 20 } }] }),
  ).toContain('step "design" expectedExitCodes key "unknown" is not a step outcome')
  expect(
    validateStepCatalogue({
      steps: [{ ...staged, expectedExitCodes: { 'merged-with-residue': -1 } }],
    }),
  ).toContain('step "design" expectedExitCodes.merged-with-residue must be a non-negative integer')
  expect(
    validateStepCatalogue({
      steps: [{ ...staged, floor: ['recorded-artifact'], expectedExitCodes: { merged: 0 } }],
    }),
  ).toContain('step "design" expectedExitCodes requires a command-exit floor')
})

test('rulingOutcomes must be a non-empty unique subset of outcomes', () => {
  const staged = { ...step, stage: 'plan' as const, outcomes: ['needed', 'clear'] }
  expect(validateStepCatalogue({ steps: [{ ...staged, rulingOutcomes: ['needed'] }] })).toEqual([])
  expect(validateStepCatalogue({ steps: [{ ...staged, rulingOutcomes: [] }] })).toContain(
    'step "design" rulingOutcomes must be a non-empty array',
  )
  expect(validateStepCatalogue({ steps: [{ ...staged, rulingOutcomes: ['unknown'] }] })).toContain(
    'step "design" rulingOutcomes must be a non-empty unique subset of outcomes',
  )
  expect(
    validateStepCatalogue({ steps: [{ ...staged, rulingOutcomes: ['needed', 'needed'] }] }),
  ).toContain('step "design" rulingOutcomes must be a non-empty unique subset of outcomes')
})

test('outcomeFloors keys must be declared outcomes and values must be known floor kinds', () => {
  const staged = { ...step, stage: 'plan' as const, outcomes: ['partial', 'done'] }
  expect(
    validateStepCatalogue({
      steps: [{ ...staged, outcomeFloors: { partial: ['task-open-with-notes'] } }],
    }),
  ).toEqual([])
  expect(
    validateStepCatalogue({
      steps: [{ ...staged, outcomeFloors: { unknown: ['task-open-with-notes'] } }],
    }),
  ).toContain('step "design" outcomeFloors key "unknown" must be a declared outcome')
  expect(
    validateStepCatalogue({
      steps: [{ ...staged, outcomeFloors: { partial: ['unknown-floor'] } }],
    }),
  ).toContain(
    'step "design" outcomeFloors.partial must be a non-empty unique list of known floor kinds',
  )
})

test('reenter.outcome must be one of the step outcomes', () => {
  const staged = { ...step, stage: 'plan' as const, outcomes: ['changed', 'clean'] }
  expect(
    validateStepCatalogue({
      steps: [{ ...staged, reenter: { to: 'start', outcome: 'changed' } }],
    }),
  ).toEqual([])
  expect(
    validateStepCatalogue({
      steps: [{ ...staged, reenter: { to: 'start', outcome: 'unknown' } }],
    }),
  ).toContain('step "design" reenter.outcome must be one of the step\'s outcomes')
  expect(
    validateStepCatalogue({ steps: [{ ...staged, reenter: { to: 'start' } }] as never }),
  ).toContain('step "design" reenter must be { to, outcome }')
})

test('catalogue sequences reject nesting, duplicate names, and the step namespace', () => {
  const design = { ...step, stage: 'plan' as const }
  const errors = validateStepCatalogue({
    steps: [design],
    sequences: [
      { slug: 'quality', title: 'Quality', steps: ['other'] },
      { slug: 'quality', title: 'Again', steps: ['design'] },
      { slug: 'design', title: 'Collision', steps: ['quality'] },
    ],
  })
  expect(errors).toEqual(
    expect.arrayContaining([
      'duplicate sequence slug "quality"; rename or remove one sequence',
      'slug "design" names both a step and a sequence; rename either the step or the sequence',
      'sequence "quality" references missing step "other"; add that step or edit the sequence',
      'sequence "design" names sequence "quality"; replace it with that sequence\'s step slugs',
    ]),
  )
})

test('stored legacy steps normalize job fields without revalidation', () => {
  const legacy = { ...step, jobs: undefined, actions: undefined }
  expect(
    compatibleCatalogueStep({
      ...legacy,
      job: 'implement',
      autonomy: 'manual',
      floor: ['human-ruling'],
    } as never),
  ).toMatchObject({ autonomy: 'ask', floor: ['ruling'], jobs: ['implement'], actions: [] })
  expect(compatibleCatalogueStep({ ...legacy, job: null } as never)).toMatchObject({
    jobs: [],
    actions: [],
  })
})

test('step validation names unknown jobs and actions with the step slug', () => {
  const staged = { ...step, stage: 'plan' as const }
  expect(validateStepCatalogue({ steps: [{ ...staged, jobs: ['unknown'] }] })).toContain(
    'step "design" names unknown job "unknown"',
  )
  expect(validateStepCatalogue({ steps: [{ ...staged, actions: ['publish'] }] })).toContain(
    'step "design" names unknown action "publish"',
  )
})

test('dispatch and judging vocabulary is validated beside jobs', () => {
  const staged = { ...step, stage: 'review' as const, floor: ['review-owed' as const] }
  expect(
    validateStepCatalogue({
      steps: [
        {
          ...staged,
          jobs: ['review-lens'],
          dispatch: 'required',
          dispatchWaivedBy: ['no-lens-owed'],
          judges: ['review-lens'],
        },
      ],
    }),
  ).toEqual([])
  expect(
    validateStepCatalogue({
      steps: [
        {
          ...staged,
          dispatch: 'optional',
          dispatchWaivedBy: ['recorded-artifact'],
          judges: ['unknown'],
        },
      ],
    }),
  ).toEqual(
    expect.arrayContaining([
      'step "design" dispatch must be "required"',
      'step "design" dispatchWaivedBy requires dispatch: required',
      'step "design" dispatchWaivedBy names unknown fact "recorded-artifact"',
      'step "design" judges unknown job "unknown"',
    ]),
  )
})

test('a repository-writing job requires dispatch: required', () => {
  expect(
    validateStepCatalogue({
      steps: [{ ...step, stage: 'implement' as const, jobs: ['implement'] }],
    }),
  ).toContain(
    'step "design" declares repository-writing job "implement" without dispatch; add "dispatch: required" to the step',
  )
  expect(
    validateStepCatalogue({
      steps: [{ ...step, stage: 'implement' as const, jobs: ['implement'], dispatch: 'optional' }],
    }),
  ).toEqual(['step "design" dispatch must be "required"'])
})

test('steps must declare every job their bodies prescribe', () => {
  const staged = { ...step, stage: 'review' as const }
  for (const command of [
    `${PLATFORM_SLUG} run start review-lens --key DEV-1 "Review it."`,
    `${PLATFORM_SLUG} workflow dispatch review-lens --cursor 17 "Review it."`,
  ]) {
    const body = `Dispatch \`${command}\`.`
    expect(validateStepCatalogue({ steps: [{ ...staged, body }] })).toContain(
      'step "design" prescribes job "review-lens" but does not declare it in jobs; add "review-lens" to the step\'s jobs',
    )
    expect(validateStepCatalogue({ steps: [{ ...staged, body, jobs: ['review-lens'] }] })).toEqual(
      [],
    )
  }
})

test('step bodies refuse repository-relative file citations', () => {
  const definition = (body: string) => ({
    steps: [{ ...step, stage: 'plan' as const, body }],
  })

  expect(validateStepCatalogue(definition('Read scripts/x.ts.'))).toContain(
    'step "design" body cites repository file scripts/x.ts; a step is served to every project, so name the file through a project fact or the project\'s canon instead',
  )
  expect(validateStepCatalogue(definition('Read `.agents/rules/a.md`.'))).toContain(
    'step "design" body cites repository file .agents/rules/a.md; a step is served to every project, so name the file through a project fact or the project\'s canon instead',
  )
  for (const citation of [
    `/absolute/path/to/main-checkout/bin/${PLATFORM_SLUG}`,
    `./bin/${PLATFORM_SLUG}`,
    '{{gate}}',
    'https://example.com/a.md',
  ]) {
    expect(validateStepCatalogue(definition(`Run ${citation}.`))).toEqual([])
  }
})

test('a floor list cannot hold noted beside another kind', () => {
  const refusal = 'step "design" floor list cannot hold noted beside another kind'
  for (const override of [
    { floor: ['ruling', 'noted'] },
    { floor: ['noted', 'recorded-artifact'] },
    { outcomes: ['a'], outcomeFloors: { a: ['noted', 'command-exit'] } },
  ])
    expect(
      validateStepCatalogue({ steps: [{ ...step, stage: 'ship', ...override }] }).join(),
    ).toContain(refusal)
  expect(validateStepCatalogue({ steps: [{ ...step, stage: 'ship', floor: ['noted'] }] })).toEqual(
    [],
  )
})

test('operatorRuling requires a ruling floor', () => {
  expect(
    validateStepCatalogue({
      steps: [{ ...step, stage: 'ship', floor: ['tracker-transition'], operatorRuling: true }],
    }),
  ).toContain('step "design" operatorRuling requires a ruling floor')
  expect(
    validateStepCatalogue({ steps: [{ ...step, stage: 'ship', operatorRuling: true }] }),
  ).toEqual([])
  expect(
    validateStepCatalogue({
      steps: [
        {
          ...step,
          stage: 'ship',
          floor: ['recorded-artifact'],
          outcomes: ['needed', 'clear'],
          rulingOutcomes: ['needed'],
          operatorRuling: true,
        },
      ],
    }),
  ).toEqual([])
  expect(
    validateStepCatalogue({
      steps: [
        {
          ...step,
          stage: 'ship',
          floor: ['recorded-artifact'],
          outcomes: ['changed', 'clean'],
          reenter: { to: 'design', outcome: 'changed' },
          operatorRuling: true,
        },
      ],
    }),
  ).toEqual([])
  expect(
    validateStepCatalogue({
      steps: [
        {
          ...step,
          stage: 'ship',
          floor: ['{{shipTo.closeFloor}}'],
          operatorRuling: true,
        },
      ],
    }),
  ).toEqual([])
  expect(
    validateStepCatalogue({ steps: [{ ...step, stage: 'ship', floor: ['prefix {{floor}}'] }] }),
  ).toContain('step "design" has invalid floor kind "prefix {{floor}}"')
})

test('commandEvidence gate requires a non-deferrable command-exit floor', () => {
  expect(
    validateStepCatalogue({
      steps: [{ ...step, stage: 'ship', floor: ['command-exit'], commandEvidence: 'gate' }],
    }),
  ).toEqual([])
  expect(
    validateStepCatalogue({
      steps: [{ ...step, stage: 'ship', floor: ['ruling'], commandEvidence: 'gate' }],
    }),
  ).toContain('step "design" commandEvidence requires a command-exit floor')
  expect(
    validateStepCatalogue({
      steps: [
        {
          ...step,
          stage: 'ship',
          floor: ['command-exit'],
          deferrable: ['command-exit'],
          commandEvidence: 'gate',
        },
      ],
    }),
  ).toContain('step "design" cannot defer command-exit when commandEvidence is "gate"')
})

test('pull-request commandEvidence requires a capable floor and cannot defer command-exit', () => {
  for (const floor of [['command-exit'], ['recorded-artifact']])
    expect(
      validateStepCatalogue({
        steps: [{ ...step, stage: 'ship', floor, commandEvidence: 'pull-request' }],
      }),
    ).toEqual([])
  expect(
    validateStepCatalogue({
      steps: [{ ...step, stage: 'ship', floor: ['ruling'], commandEvidence: 'pull-request' }],
    }),
  ).toContain(
    'step "design" pull-request commandEvidence requires a command-exit or recorded-artifact floor',
  )
  expect(
    validateStepCatalogue({
      steps: [
        {
          ...step,
          stage: 'ship',
          floor: ['command-exit'],
          deferrable: ['command-exit'],
          commandEvidence: 'pull-request',
        },
      ],
    }),
  ).toContain('step "design" cannot defer command-exit when commandEvidence is "pull-request"')
})

test(`${PLATFORM_SLUG} run start dispatches require a prompt or file`, () => {
  const definition = (body: string) => ({
    steps: [
      {
        ...step,
        stage: 'implement',
        body,
        jobs: ['implement', 'review-lens'],
        dispatch: 'required',
      },
    ],
  })

  expect(
    validateStepCatalogue(
      definition(`Dispatch \`${PLATFORM_SLUG} run start implement --key DEV-1\`.`),
    ),
  ).toContain(
    `step "design" dispatch "${PLATFORM_SLUG} run start implement --key DEV-1" must include --file or a double-quoted argument`,
  )
  expect(
    validateStepCatalogue(
      definition(`Dispatch \`${PLATFORM_SLUG} run start implement --key "DEV-1"\`.`),
    ),
  ).toContain(
    `step "design" dispatch "${PLATFORM_SLUG} run start implement --key "DEV-1"" must include --file or a double-quoted argument`,
  )
  expect(
    validateStepCatalogue(
      definition(`Dispatch \`${PLATFORM_SLUG} run start implement --key DEV-1 --file\`.`),
    ),
  ).toContain(
    `step "design" dispatch "${PLATFORM_SLUG} run start implement --key DEV-1 --file" must include --file or a double-quoted argument`,
  )
  expect(
    validateStepCatalogue(
      definition(
        `Dispatch \`${PLATFORM_SLUG} run start implement --key DEV-1 "Implement the specified change."\`.`,
      ),
    ),
  ).toEqual([])
  expect(
    validateStepCatalogue(
      definition(
        `Dispatch \`${PLATFORM_SLUG} run start review-lens --review b --key AB-1 --lens correctness --mcp "Review AB-1: the change."\`.`,
      ),
    ),
  ).toEqual([])
  expect(
    validateStepCatalogue(
      definition(
        `Dispatch \`/checkout/bin/${PLATFORM_SLUG} run start implement --key DEV-1 --file specification.md\`.`,
      ),
    ),
  ).toEqual([])
})

test('promoting a stored pre-validator draft revalidates before changing production', () => {
  const d = new Database(':memory:')
  d.exec('PRAGMA foreign_keys=ON')
  applyMigrations(d)
  seedWorkflows(d)
  const production = productionStepCatalogue(d)
  const invalid = {
    steps: production.definition.steps.map((item) =>
      item.slug === 'diagnose'
        ? { ...item, body: `Dispatch \`${PLATFORM_SLUG} run start diagnose --key {{key}}\`.` }
        : item,
    ),
  }
  d.query(
    `INSERT INTO step_catalogue_version
      (record_id,catalogue_record_id,n,status,definition,author,reason,created_at)
      VALUES (?,?,2,'draft',?,'legacy','pre-validator draft','2026-01-01T00:00:00.000Z')`,
  ).run(newRecordId(), production.owner_record_id, JSON.stringify(invalid))

  expect(() => promoteStepCatalogueLocal(2, 'promote legacy', 'architect', d)).toThrow(
    `step "diagnose" dispatch "${PLATFORM_SLUG} run start diagnose --key {{key}}" must include --file or a double-quoted argument`,
  )
  expect(productionStepCatalogue(d).n).toBe(production.n)
  expect(showStepCatalogue(2, d).status).toBe('draft')
})

test('a missing sequence error is not reported as a removed-step workflow reference', () => {
  const d = workflowDatabase()
  const current = productionStepCatalogue(d).definition
  const withSequence = setStepCatalogueLocal(
    {
      steps: current.steps,
      sequences: [{ slug: 'quality', title: 'Quality', steps: ['lens'] }],
    },
    'add sequence',
    'test',
    d,
  )
  promoteStepCatalogueLocal(withSequence.n, 'publish sequence', 'test', d)
  const workflow = setWorkflowLocal(
    'sequence-only-reference',
    {
      title: 'Sequence reference',
      description: 'References a catalogue sequence.',
      arguments: [],
      modes: [
        {
          slug: 'default',
          title: 'Default',
          default: true,
          steps: [{ sequence: 'quality' }],
        },
      ],
    },
    'use sequence',
    'test',
    d,
  )
  promoteWorkflowLocal('sequence-only-reference', workflow.n, 'publish workflow', 'test', d)
  const withoutSequence = setStepCatalogueLocal(
    { steps: current.steps },
    'drop sequence',
    'test',
    d,
  )

  let refusal: unknown
  try {
    promoteStepCatalogueLocal(withoutSequence.n, 'publish catalogue', 'test', d)
  } catch (error) {
    refusal = error
  }
  expect(refusal).toBeInstanceOf(CatalogueProductionReferenceRefusal)
  expect((refusal as CatalogueProductionReferenceRefusal).workflowSlugs).toEqual([])
  expect((refusal as CatalogueProductionReferenceRefusal).otherErrorCount).toBe(1)
})
