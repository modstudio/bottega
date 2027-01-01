// concern: work workflow contract shared by the SQLite and Postgres lifecycle stores

import type { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { newRecordId } from '../../../shared/record-id.ts'
import { installTaskShow } from '../../test/fixtures/task-reader.ts'
import type { RecordLifecycleClient } from '../record/record-api-client-lifecycle.ts'
import { builtInAutonomyScope, resolveAutonomy } from './autonomy.ts'
import { flowClosedSteps } from './flow-cursor-row.ts'
import { flowCursorStore } from './flow-cursor-store.ts'
import { listedPinnedDefinition } from './flow-read-store.ts'
import { assignFlowTask } from './flow-task.ts'
import { type ShippingWork, shippingWork } from './flow-work-shipping.fixture.ts'
import { installTaskReader, taskReader } from './task-read-port.ts'
import { startWorkflowChild } from './workflow-child-service.ts'
import { awaitWorkflowRuling, composeWorkflowWithCursor } from './workflow-cursor.ts'
import { closeCursorResult } from './workflow-cursor-close.ts'
import { ruleWorkflow } from './workflow-cursor-ruling.ts'
import { getWorkflowStepWithCursor } from './workflow-cursor-serve.ts'
import { closedStepsFromTrail } from './workflow-cursor-trail.ts'
import type { WorkflowEvidenceInput } from './workflow-evidence-input.ts'
import { workflowReadSpaceFor } from './workflow-read-space.ts'
import { recordedStepPlan } from './workflow-step-plan.ts'
import { attachWorkflowTextByHandle } from './workflow-text.ts'
import { parseWorkflowTree } from './workflow-tree.ts'
import { collectWorkflowTree } from './workflow-tree-files.ts'
import { composeWorkflow } from './workflows.ts'

type WorkFixturePorts = {
  database: Database
  record: RecordLifecycleClient
  projectId: string
  pin: { workflowVersionId: string; catalogueVersionId: string }
}
type WithWorkFixture = (use: (fixture: WorkFixturePorts) => Promise<void>) => Promise<void>

const root = fileURLToPath(new URL('../../..', import.meta.url))
const destination = { destinationSpaceId: '' }

function loadWork({ database, pin }: WorkFixturePorts, project: string, slug: string) {
  const { workflows, steps, sequences } = parseWorkflowTree(collectWorkflowTree(root))
  const definition = workflows.find(({ slug }) => slug === 'work')!.definition
  const space = workflowReadSpaceFor(database, project)
  database.run('UPDATE workflow SET slug=?, space_id=? WHERE record_id=?', [
    slug,
    space,
    pin.workflowVersionId,
  ])
  database.run('UPDATE step_catalogue SET slug=?, space_id=? WHERE record_id=?', [
    'shared',
    space,
    pin.catalogueVersionId,
  ])
  database.run('UPDATE workflow_version SET definition=?, space_id=? WHERE record_id=?', [
    JSON.stringify(definition),
    space,
    pin.workflowVersionId,
  ])
  database.run(
    'UPDATE step_catalogue_version SET catalogue_record_id=?, definition=?, space_id=? WHERE record_id=?',
    [pin.catalogueVersionId, JSON.stringify({ steps, sequences }), space, pin.catalogueVersionId],
  )
  database.run('UPDATE project SET settings=json_patch(settings, ?) WHERE name=?', [
    JSON.stringify({
      tracker: { protocol: 'hub' },
      docs: { protocol: 'orch-docs' },
      flowTrial: true,
      autonomy: { 'ship-to': 'trunk' },
      trunk: 'main',
      gate: 'true',
      release: { rungs: [], mergeMethod: 'squash', requiredChecks: [] },
    }),
    project,
  ])
  return {
    resolution: resolveAutonomy(
      steps,
      [
        { name: 'session', settings: { 'ship-to': 'production' } },
        builtInAutonomyScope(definition.defaultPreset),
      ],
      slug,
    ),
  }
}

async function startWorkAt(
  fixture: WorkFixturePorts,
  project: string,
  identity: { key: string; session: string; taskRecordId: string; workflowSlug: string },
  mode: 'epic' | 'feature',
  at: 'start' | 'close-task' | 'promote-release',
  throughMerge: boolean,
  covered = true,
) {
  const { database, record, pin, projectId } = fixture
  const { key, session, taskRecordId } = identity
  const store = flowCursorStore(
    record,
    destination,
    { project, taskRecordId },
    (change) => listedPinnedDefinition(change, project, database)!,
  )
  const flow = await record.openLifecycleFlow(
    { projectId, session, machine: 'fixture-machine' },
    destination,
  )
  const keyed = await record.assignLifecycleFlow(
    { id: flow.id, session, epoch: flow.epoch, taskKey: key, kind: mode },
    destination,
  )
  const work = composeWorkflow(identity.workflowSlug, project, mode, { key }, database, {
    versionRecordId: pin.workflowVersionId,
    catalogueVersionRecordId: pin.catalogueVersionId,
  })
  const step = work.steps.find(({ slug }) => slug === at)!
  const prior = work.steps.slice(0, step.n - 1).map(({ slug }, ordinal) => ({
    slug,
    n: ordinal + 1,
    at: flow.createdAt,
    note: 'Completed the prior step.',
    ...(slug === 'merge-pr' && throughMerge ? { outcome: 'merged' } : {}),
  }))
  await store.start(
    keyed,
    { ...pin, mode, arguments: { key }, stepPlan: recordedStepPlan(work) ?? null },
    step,
    covered ? prior : prior.slice(-1),
  )
  return keyed.number!
}

function epicChild(key: string) {
  let childStatus = 'open'
  return {
    addEpicChild() {
      const reader = taskReader()
      installTaskReader({
        ...reader,
        list: async () => {
          const { task } = await reader.show(key)
          return [
            {
              ...task,
              key: 'DEV-403',
              record_id: newRecordId(),
              parent_key: key,
              status: childStatus,
              status_category: childStatus,
            },
          ]
        },
      })
    },
    finishEpicChild() {
      childStatus = 'done'
    },
  }
}

function workFixture(fixture: WorkFixturePorts, project: string, workflowSlug = 'work') {
  const { database, record } = fixture
  const production = loadWork(fixture, project, workflowSlug)
  const session = newRecordId()
  const taskRecordId = newRecordId()
  const key = `DEV-${Number.parseInt(taskRecordId.slice(-12), 16)}`
  const restore = installTaskShow({
    key,
    record_id: taskRecordId,
    project,
    title: 'Work fixture',
    parent_key: null,
    source: 'fixture',
    status: 'done',
    status_category: 'done',
    last_seen: null,
    body: null,
    opened_at: null,
  })
  const context = {
    session,
    taskRecordId,
    taskKey: key,
    lifecycleClient: record,
    lifecycleDestination: destination,
  }
  return {
    key,
    context,
    restore,
    ...epicChild(key),
    production,
    startAt: (
      mode: 'epic' | 'feature',
      at: 'start' | 'close-task' | 'promote-release',
      throughMerge: boolean,
      covered = true,
    ) =>
      startWorkAt(
        fixture,
        project,
        { key, session, taskRecordId, workflowSlug },
        mode,
        at,
        throughMerge,
        covered,
      ),
    advance(
      cursor: number,
      outcome?: string,
      evidence: WorkflowEvidenceInput = { task: key },
      state = 'done',
      shipping?: ShippingWork,
      slug?: string,
    ) {
      return closeCursorResult(
        {
          action: 'next',
          note: 'Recorded the result.',
          context,
          args:
            slug === 'build' && shipping
              ? { branch: shipping.branch, worktree: shipping.path }
              : {},
          project,
          cursor,
          outcome,
          evidence,
          live: shipping ? production : undefined,
          floorPorts: {
            ...shipping?.ports(slug),
            resolveCheckout: () => ({
              project,
              checkoutPath: '/fixture',
              headIsTipOrAncestor: true,
              landingBranch: 'main',
            }),
            readTask: () => ({
              key,
              recordId: taskRecordId,
              updatedAt: null,
              status: state,
              statusCategory: state,
              commentIds: [],
            }),
          },
        },
        database,
      )
    },
  }
}

const planning = [
  ['dedupe'],
  ['refresh'],
  ['discover'],
  ['research', 'neither'],
  ['prior-art'],
  ['design', 'neither'],
  ['decompose'],
  ['signoff'],
] as const
const walks = {
  explore: [['close', 'answered']],
  feature: [...planning, ['write', 'recorded'], ['close-task', 'recorded']],
  fix: [['refresh'], ['diagnose', 'no-defect'], ['close-task', 'done']],
  epic: [...planning, ['write', 'written'], ['start', 'epic-done'], ['close-task', 'done']],
  operation: [
    ['start', 'ready'],
    ['confirm-write', 'production'],
    ['confirm-production-write'],
    ['act'],
    ['close-task', 'done'],
  ],
} as const

async function walkTrackedWork(
  fixture: WorkFixturePorts,
  project: string,
  kind: keyof typeof walks,
  work: ReturnType<typeof workFixture>,
  shipping?: ShippingWork,
) {
  const { database } = fixture
  const { context, key } = work
  const opened = await composeWorkflowWithCursor(
    'work',
    project,
    'explore',
    {},
    {
      ...context,
      taskKey: undefined,
      taskRecordId: null,
    },
    database,
    {},
    shipping ? work.production : {},
  )
  const cursor = opened.cursor!.id
  let next = opened.cursor!.slug
  const walk = async (steps: readonly (readonly string[])[], mode: string) => {
    for (const [slug, outcome] of steps) {
      expect(next).toBe(slug!)
      const evidence =
        shipping?.evidence(slug!) ??
        (await workStepEvidence(fixture, project, work, cursor, mode, slug!, outcome))
      if (outcome === 'epic-done') {
        await expect(work.advance(cursor, outcome, evidence)).rejects.toThrow(
          'unfinished descendants: DEV-403',
        )
        work.finishEpicChild()
      }
      const state =
        outcome === 'ready' ? 'active' : slug === 'waiting-for-review' ? 'review' : 'done'
      if (shipping && slug === 'close-task') {
        await expect(
          work.advance(cursor, outcome, evidence, state, shipping, 'unmerged'),
        ).rejects.toThrow('merged pull request')
        shipping.pullRequestReads.length = 0
      }
      const result = await work.advance(cursor, outcome, evidence, state, shipping, slug)
      next = result.stepSlug ?? ''
    }
  }
  await walk([['frame'], ['investigate'], ['discuss']], 'explore')
  if (kind === 'epic') work.addEpicChild()
  if (kind !== 'explore') {
    const assigned = await assignFlowTask({
      database,
      project,
      kind,
      key,
      cursor,
      session: context.session,
      lookup: async () => ({
        project,
        key,
        record_id: context.taskRecordId,
        status_category: 'open',
      }),
    })
    expect(assigned.cursor).toBe(cursor)
    next = assigned.step!
  }
  await walk(shipping ? fullWalks[kind as 'feature' | 'fix'] : walks[kind], kind)
  expect(next).toBe('')
  if (shipping) {
    expect(shipping.pullRequestReads).toContainEqual(['close-task', 42])
    const {
      items: [change],
    } = await fixture.record.listLifecycleChanges(
      { projectId: fixture.projectId, number: cursor },
      destination,
    )
    const { items: attempts } = await fixture.record.listLifecycleAttempts(
      { changeId: change!.id },
      destination,
    )
    const closed = closedStepsFromTrail(flowClosedSteps(attempts))
    expect(closed.map(({ slug, skipped }) => (skipped ? `skip:${slug}` : slug))).toEqual(
      expectedShippingTrail(kind as 'feature' | 'fix'),
    )
  }
}

async function workStepEvidence(
  fixture: WorkFixturePorts,
  project: string,
  work: ReturnType<typeof workFixture>,
  cursor: number,
  mode: string,
  slug: string,
  outcome: string | undefined,
): Promise<WorkflowEvidenceInput> {
  const { context, key } = work
  const { database } = fixture
  const args: Record<string, string> = mode === 'explore' ? {} : { key }
  if (
    [
      'close',
      'discover',
      'design-signoff',
      'signoff',
      'triage-findings',
      'confirm-write',
      'confirm-production-write',
    ].includes(slug)
  ) {
    await awaitWorkflowRuling(
      'work',
      project,
      mode,
      args,
      'Is the recorded disposition approved?',
      context,
      database,
      () => {},
      cursor,
    )
    const ruler = await ruleWorkflow(
      'work',
      project,
      mode,
      args,
      'The disposition is approved.',
      true,
      'cli',
      context,
      database,
      cursor,
    )
    return { ruling: ruler.questionId }
  }
  if (slug === 'refresh') {
    const id = newRecordId()
    database.run(
      `INSERT INTO probe (record_id,command,cwd,head_commit,exit_code,output_tail,created_at,kind,session_id)
       VALUES (?,'["true"]','/fixture','head',0,'Read the task.',?,'exec',?)`,
      [id, new Date().toISOString(), context.session],
    )
    return { artifacts: [`exec:${id}`] }
  }
  if (
    slug === 'start' ||
    slug === 'waiting-for-review' ||
    (slug === 'close-task' && outcome === 'done')
  )
    return { task: key }
  const body = [
    '## Overlap search',
    'The existing tasks and rules were read.',
    '## Conformance',
    'The task follows the project rules.',
    '## Database changes',
    'None.',
    '## New significant names',
    'None.',
  ].join('\n\n')
  const artifact = await attachWorkflowTextByHandle(cursor, body, context, database, async () => {})
  return { artifacts: [artifact] }
}

export function flowWorkContract(project: string, withFixture: WithWorkFixture) {
  test.each(Object.keys(walks) as (keyof typeof walks)[])(
    'work runs %s from the first question to close',
    (kind) =>
      withFixture(async (fixture) => {
        const work = workFixture(fixture, project)
        try {
          await walkTrackedWork(fixture, project, kind, work)
        } finally {
          work.restore()
        }
      }),
  )
  test('only explicit compose with the project trial enabled can open work', () =>
    withFixture(async (fixture) => {
      const work = workFixture(fixture, project)
      const context = { ...work.context, taskRecordId: null, taskKey: undefined }
      try {
        await expect(
          getWorkflowStepWithCursor(
            'work',
            project,
            'frame',
            {},
            'explore',
            context,
            fixture.database,
            {},
          ),
        ).rejects.toThrow('open a flow with')
        fixture.database.run(
          "UPDATE project SET settings=json_set(settings, '$.flowTrial', json('false')) WHERE name=?",
          [project],
        )
        await expect(
          composeWorkflowWithCursor(
            'work',
            project,
            'explore',
            {},
            context,
            fixture.database,
            {},
            {},
          ),
        ).rejects.toThrow('does not open flows')
        expect(
          (
            await fixture.record.listLifecycleFlows(
              { projectId: fixture.projectId, session: context.session, open: true },
              destination,
            )
          ).items,
        ).toEqual([])
      } finally {
        work.restore()
      }
    }))

  test.each(['feature', 'fix'] as const)('work ships %s from frame to close-task', (kind) =>
    withFixture(async (fixture) => {
      const work = workFixture(fixture, project)
      const path = mkdtempSync(join(tmpdir(), 'work-shipping-'))
      try {
        const shipping = shippingWork(fixture.database, project, work, path)
        await walkTrackedWork(fixture, project, kind, work, shipping)
      } finally {
        rmSync(path, { recursive: true, force: true })
        work.restore()
      }
    }),
  )

  workClosingContract(project, withFixture)
  workKeyContract(project, withFixture)
  workChildContract(project, withFixture)
}

function workClosingContract(project: string, withFixture: WithWorkFixture) {
  test('work closes an epic without a merged pull request', () =>
    withFixture(async (fixture) => {
      const work = workFixture(fixture, project)
      try {
        const cursor = await work.startAt('epic', 'close-task', false)
        await expect(work.advance(cursor, 'partial')).rejects.toThrow('done or recorded')
        expect(await work.advance(cursor, 'done')).toMatchObject({
          cursorNumber: cursor,
          finished: true,
        })
      } finally {
        work.restore()
      }
    }))

  test('work ends without shipping when start closes no-ship', () =>
    withFixture(async (fixture) => {
      const work = workFixture(fixture, project)
      try {
        const cursor = await work.startAt('feature', 'start', false)
        expect(await work.advance(cursor, 'no-ship')).toMatchObject({ stepSlug: 'close-task' })
        expect(await work.advance(cursor, 'done')).toMatchObject({ finished: true })
      } finally {
        work.restore()
      }
    }))

  test('work stops promotion at the merge on an artifact', () =>
    withFixture(async (fixture) => {
      const work = workFixture(fixture, project)
      try {
        const cursor = await work.startAt('feature', 'promote-release', true)
        const evidence = await workStepEvidence(
          fixture,
          project,
          work,
          cursor,
          'feature',
          'promote-release',
          'stop-at-merge',
        )
        expect(await work.advance(cursor, 'stop-at-merge', evidence)).toMatchObject({
          stepSlug: 'close-task',
        })
        await expect(work.advance(cursor, 'recorded')).rejects.toThrow(
          'this flow merged a pull request',
        )
      } finally {
        work.restore()
      }
    }))

  test('work refuses to record a task after its pull request merged', () =>
    withFixture(async (fixture) => {
      const work = workFixture(fixture, project)
      try {
        const cursor = await work.startAt('feature', 'close-task', true)
        await expect(work.advance(cursor, 'recorded')).rejects.toThrow(
          'this flow merged a pull request',
        )
      } finally {
        work.restore()
      }
    }))
}

function workKeyContract(project: string, withFixture: WithWorkFixture) {
  test.each([
    ['explore', true, 'takes no task'],
    ['feature', false, 'needs a task'],
  ] as const)('work refuses %s with key %p before it opens a flow', (mode, keyed, message) =>
    withFixture(async (fixture) => {
      const work = workFixture(fixture, project)
      const context = keyed
        ? work.context
        : { ...work.context, taskRecordId: null, taskKey: undefined }
      try {
        await expect(
          composeWorkflowWithCursor(
            'work',
            project,
            mode,
            keyed ? { key: work.key } : {},
            context,
            fixture.database,
            {},
            {},
          ),
        ).rejects.toThrow(message)
        const { items } = await fixture.record.listLifecycleFlows(
          { projectId: fixture.projectId, session: context.session, open: true },
          destination,
        )
        expect(items).toEqual([])
      } finally {
        work.restore()
      }
    }),
  )
}

function workChildContract(project: string, withFixture: WithWorkFixture) {
  test.each([
    [true, 'feature'],
    [false, 'feature'],
    [true, 'epic'],
  ] as const)('work starts a child at the entry its epic covered (%p, %s)', (covered, kind) =>
    withFixture(async (fixture) => {
      const workflowSlug = covered ? 'work' : 'alternate-work'
      const work = workFixture(fixture, project, workflowSlug)
      const reader = taskReader()
      const { task: epic } = await reader.show(work.key)
      const childRecordId = newRecordId()
      const child = {
        ...epic,
        key: `DEV-${Number.parseInt(childRecordId.slice(-12), 16)}`,
        record_id: childRecordId,
        parent_key: epic.key,
        status: 'open',
        status_category: 'open',
      }
      installTaskReader({
        ...reader,
        show: async (key) => ({ task: key === child.key ? child : epic }),
        list: async () => [
          epic,
          child,
          ...(kind === 'epic'
            ? [{ ...child, key: 'DEV-404', record_id: newRecordId(), parent_key: child.key }]
            : []),
        ],
      })
      try {
        const cursor = await work.startAt('epic', 'start', false, covered)
        const opened = await startWorkflowChild(
          { project, cursor, task: child.key, callerSession: work.context.session },
          async () => {},
          fixture.database,
        )
        expect(opened).toMatchObject({
          child: child.key,
          kind,
          parentFlowRecordId: null,
          parentEpic: { key: epic.key, number: cursor },
          cursor: { slug: covered ? 'start' : 'dedupe' },
          note: expect.stringContaining(`workflow compose ${workflowSlug} --mode fix`),
        })
        const { items } = await fixture.record.listLifecycleFlows(
          { projectId: fixture.projectId, taskKeys: [child.key] },
          destination,
        )
        expect(
          listedPinnedDefinition(items[0]!.change, project, fixture.database)?.workflow.slug,
        ).toBe(workflowSlug)
        const skipped = closedStepsFromTrail(flowClosedSteps(items[0]!.attempts))
        if (covered) {
          expect(skipped.length).toBeGreaterThan(0)
          expect(skipped.every(({ note }) => note.includes(`planned in epic flow ${cursor}`))).toBe(
            true,
          )
        }
      } finally {
        work.restore()
      }
    }),
  )
}

const shippingSteps = [
  ['rebase-trunk'],
  ['scope'],
  ['flag-check'],
  ['review-lenses'],
  ['triage-findings'],
  ['apply-findings', 'applied'],
  ['record-review'],
  ['docs-deviations', 'no-deviations'],
  ['docs-apply'],
  ['run-gate'],
  ['acceptance', 'owed'],
  ['open-pr'],
  ['waiting-for-review', 'review'],
  ['judge-after-ci', 'judged'],
  ['merge-pr', 'merged'],
  ['finish-ship-cleanup'],
  ['judge-after-landing', 'judged'],
  ['promote-release', 'promoted'],
  ['judge-after-release', 'judged'],
] as const

const fullWalks = {
  feature: [
    ...planning.slice(0, 3),
    ['suggest-collaborators'],
    ...planning.slice(3, 5),
    ['design', 'schema-or-names'],
    ['design-signoff', 'approved'],
    ...planning.slice(6),
    ['write', 'written'],
    ['start', 'ready'],
    ['build'],
    ...shippingSteps,
    ['close-task', 'done'],
  ],
  fix: [
    ['refresh'],
    ['diagnose', 'schema-or-names'],
    ['design', 'schema-or-names'],
    ['design-signoff', 'approved'],
    ['measure-class'],
    ['reproduce'],
    ['start', 'ready'],
    ['build'],
    ['verify'],
    ['blast-radius'],
    ...shippingSteps,
    ['resolve-signal', 'not-applicable'],
    ['close-task', 'done'],
  ],
} as const

function expectedShippingTrail(kind: 'feature' | 'fix') {
  const first = ['frame', 'investigate', 'discuss', 'skip:close']
  const beforeShipping =
    kind === 'feature'
      ? [
          'dedupe',
          'refresh',
          'discover',
          'suggest-collaborators',
          'research',
          'prior-art',
          'design',
          'design-signoff',
          'decompose',
          'signoff',
          'write',
          'start',
          'build',
        ]
      : [
          'refresh',
          'diagnose',
          'design',
          'design-signoff',
          'measure-class',
          'reproduce',
          'start',
          'build',
          'verify',
          'blast-radius',
        ]
  return [
    ...first,
    ...beforeShipping,
    'rebase-trunk',
    'scope',
    'flag-check',
    'review-lenses',
    'triage-findings',
    'apply-findings',
    'record-review',
    'docs-deviations',
    'docs-apply',
    'run-gate',
    'acceptance',
    'open-pr',
    'waiting-for-review',
    'judge-after-ci',
    'merge-pr',
    'finish-ship-cleanup',
    'judge-after-landing',
    'promote-release',
    'judge-after-release',
    ...(kind === 'fix' ? ['resolve-signal'] : []),
    'close-task',
  ]
}
