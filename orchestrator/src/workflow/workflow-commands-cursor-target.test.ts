import { afterEach, beforeEach, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { withRequestedSpace } from '../../../shared/command-space.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { hostedStoredDoc } from '../../test/fixtures/record-api-docs.ts'
import { catalogueVersionRecordId, workflowVersionRecordId } from '../../test/fixtures/workflow.ts'
import { passEveryFloor } from '../../test/workflow-floor-pass.ts'
import { db, sessionId } from '../database/db.ts'
import { upsertProject } from '../project/projects.ts'
import { rememberProjectSpace } from '../project-space-cache.ts'
import { machineId } from '../record/machine-identity.ts'
import {
  type HostedTaskFlow,
  TASK_FLOW_OPEN_STAGE_STATES,
} from '../record/record-task-flow-contract.ts'
import { installOverrideRequest } from '../refusal-override/refusal-override-pass.ts'
import { productionStepCatalogue } from './step-catalogue.ts'
import { composeWorkflowWithCursor } from './workflow-cursor.ts'
import { cursorCommandTarget } from './workflow-cursor-command-target.ts'
import {
  workflowCommandPresentation as presentation,
  publishCursorWorkflowFixture as publishCursorWorkflow,
  registerCurrentWorkflowProject,
  runWorkflowCommand as workflowCommand,
  workflowRecordedArtifact,
} from './workflow-store.fixture.ts'

let priorSession: string | undefined
const previousRecordUrl = process.env.BOTTEGA_RECORD_API_URL

beforeEach(async () => {
  priorSession = process.env.CLAUDE_CODE_SESSION_ID
  process.env.CLAUDE_CODE_SESSION_ID = 'workflow-command-positionals'
})

afterEach(() => {
  installOverrideRequest(null)
  installRecordApiClient(createMemoryRecordApiClient())
  if (previousRecordUrl === undefined) delete process.env.BOTTEGA_RECORD_API_URL
  else process.env.BOTTEGA_RECORD_API_URL = previousRecordUrl
  if (priorSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID
  else process.env.CLAUDE_CODE_SESSION_ID = priorSession
})

test('mode-less step command without a cursor makes no lifecycle call', async () => {
  const slug = 'mode-less-step-no-lifecycle'
  const project = 'mode-less-step-no-lifecycle-project'
  const step = productionStepCatalogue().definition.steps.find(({ slug }) => slug === 'verify')!
  registerCurrentWorkflowProject(project)
  publishCursorWorkflow(slug, [
    { slug: 'only', title: 'Only', entry: 'Use the only mode?', steps: [step.slug] },
  ])
  let lifecycleCalls = 0

  const target = await cursorCommandTarget(
    ['workflow', 'step', slug, step.slug, '--project', project],
    undefined,
    {
      session: 'session',
      lifecycleClient: new Proxy(
        {},
        {
          get: () => () => {
            lifecycleCalls += 1
            throw new Error('unexpected lifecycle call')
          },
        },
      ) as never,
    },
    `${PLATFORM_SLUG} workflow step`,
    true,
  )

  expect(target.selectedRow).toBeUndefined()
  expect(lifecycleCalls).toBe(0)
})

test('next by cursor alone reads the authoritative row and links the hosted task', async () => {
  const slug = 'cursor-command-hosted-takeover'
  const project = 'cursor-command-hosted-takeover-project'
  const key = 'DEV-2174-fixture'
  const taskId = newRecordId()
  const flowId = newRecordId()
  const stageId = newRecordId()
  const remoteMachine = newRecordId()
  const steps = ['diagnose', 'blast-radius']
  upsertProject({
    recordId: newRecordId(),
    name: project,
    path: process.cwd(),
    stack: 'bun',
    settings: {
      gate: 'bun run check',
      trunk: 'main',
      space: 'cursor-target-space',
      docs: { protocol: 'orch-docs' },
      tracker: { kind: 'hub', protocol: 'hub' },
    },
  })
  publishCursorWorkflow(slug, [{ slug: 'default', title: 'Default', default: true, steps }])
  const projectId = db()
    .query<{ record_id: string }, [string]>('SELECT record_id FROM project WHERE name=?')
    .get(project)!.record_id
  rememberProjectSpace(db(), project, 'cursor-target-space')
  const hosted = (revision: number, ordinal: number): HostedTaskFlow => ({
    flow: {
      id: flowId,
      projectId,
      taskId,
      taskKey: key,
      state: 'open',
      openStageRecordId: stageId,
      openStageCount: 1,
      openingMachineId: remoteMachine,
      updatedMachineId: remoteMachine,
      revision,
      createdAt: '2026-11-07T10:00:00.000Z',
      updatedAt: '2026-11-07T11:00:00.000Z',
    },
    stage: {
      id: stageId,
      flowRecordId: flowId,
      projectId,
      projectName: project,
      number: 1,
      workflow: slug,
      mode: 'default',
      workflowKey: key,
      workflowVersionId: workflowVersionRecordId(db(), slug),
      workflowVersionNumber: 1,
      catalogueVersionId: catalogueVersionRecordId(db()),
      catalogueVersionNumber: 1,
      arguments: { key },
      activeOrdinal: ordinal,
      activeSlug: steps[ordinal]!,
      state: 'running',
      closedStepNotes:
        ordinal === 0
          ? []
          : [
              {
                n: 1,
                slug: steps[0]!,
                note: 'diagnosed remotely',
                at: '2026-11-07T10:30:00.000Z',
              },
            ],
      totalSteps: steps.length,
      enforcement: 'floors',
      openedMachineId: remoteMachine,
      takenOverFromMachineId: null,
      lastAdvancedMachineId: revision === 1 ? remoteMachine : machineId(),
      revision,
      createdAt: '2026-11-07T10:00:00.000Z',
      updatedAt: '2026-11-07T11:00:00.000Z',
      holder: { id: remoteMachine, displayName: 'Remote CLI machine' },
    },
  })
  installRecordApiClient({
    ...createMemoryRecordApiClient({
      taskFlowStages: [{ flow: hosted(1, 0).flow, stage: hosted(1, 0).stage! }],
    }),
    whoami: async () => ({
      user: { id: 'cursor-target-user' },
      activeSpaceId: 'cursor-target-space',
      personalSpaceId: 'cursor-target-space',
      memberships: [
        { space_id: 'cursor-target-space', slug: 'cursor-target', permission: 'write' },
      ],
    }),
    readTaskFlow: async () => hosted(1, 0),
  })
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.test'
  const cursor = 1
  const artifact = workflowRecordedArtifact(project)
  const artifactId = artifact[1].slice('doc:'.length)
  const secondClient = createMemoryRecordApiClient({
    taskFlowStages: [{ flow: { ...hosted(2, 1).flow, taskId: null }, stage: hosted(2, 1).stage! }],
  })
  installRecordApiClient({
    ...secondClient,
    whoami: async () => ({
      user: { id: 'cursor-target-user' },
      activeSpaceId: 'cursor-target-space',
      personalSpaceId: 'cursor-target-space',
      memberships: [
        { space_id: 'cursor-target-space', slug: 'cursor-target', permission: 'write' },
      ],
    }),
    readTaskFlow: async () => hosted(2, 1),
    getDoc: async () =>
      hostedStoredDoc({
        id: artifactId,
        scope: 'project',
        subject: project,
        owner: null,
        slug: 'floor-artifact',
        title: 't',
        body: 'b',
        delivery: 'inject',
        status: 'current',
        kind: 'working',
        projectName: project,
        createdAt: '2026-11-07T11:00:00.000Z',
        updatedAt: '2026-11-07T11:00:00.000Z',
        deletedAt: null,
        latestRevisionId: null,
      }),
    adoptTaskFlow: secondClient.adoptTaskFlow,
    advanceTaskFlow: secondClient.advanceTaskFlow,
  })
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.test'
  const lines: string[] = []
  let taskLookups = 0
  await workflowCommand(
    ['workflow', 'next', '--cursor', String(cursor), '--note', 'closed hosted step', ...artifact],
    presentation(lines),
    {
      json: true,
      hubTaskLookup: async () => {
        taskLookups++
        return { key, record_id: taskId, project }
      },
    },
  )

  expect(lines.join('\n')).not.toContain('Took over this workflow stage from Remote CLI machine.')
  expect(taskLookups).toBe(1)
  expect(
    db().query('SELECT record_id FROM workflow_cursor WHERE record_id=?').get(stageId),
  ).toBeNull()
})

test('cursor verbs parse every documented positional form before flags', async () => {
  const slug = 'cursor-command-positionals'
  const project = 'cursor-command-positionals-project'
  const key = 'DEV-1880-fixture'
  const catalogue = productionStepCatalogue().definition.steps
  const currentStep = catalogue.find(({ slug }) => slug === 'blast-radius')!.slug
  const nextStep = catalogue.find(({ slug }) => slug === 'fix-defect-triage')!.slug
  const steps = [currentStep, nextStep]
  registerCurrentWorkflowProject(project)
  publishCursorWorkflow(slug, [{ slug: 'default', title: 'Default', default: true, steps }])
  const opened = await composeWorkflowWithCursor(
    slug,
    project,
    'default',
    { key },
    { session: sessionId() },
    undefined,
    {},
    {},
  )
  const openedCursor = opened.cursor!.id
  const stored = db()
    .query<{ record_id: string }, [number]>('SELECT record_id FROM workflow_cursor WHERE number=?')
    .get(openedCursor)!
  const cursor = 950
  db().query('UPDATE workflow_cursor SET number=? WHERE record_id=?').run(cursor, stored.record_id)
  const rows = [
    { verb: 'step', argv: ['--cursor', String(cursor)], result: 'step' },
    { verb: 'step', argv: [slug, '--cursor', String(cursor)], result: 'step' },
    { verb: 'step', argv: ['--cursor', String(cursor), currentStep], result: 'step' },
    { verb: 'step', argv: [slug, currentStep, '--cursor', String(cursor)], result: 'step' },
    {
      verb: 'step',
      argv: [slug, currentStep, '--project', project, '--arg', `key=${key}`],
      result: 'step',
    },
    {
      verb: 'next',
      argv: ['--cursor', String(cursor), '--note', 'fixture complete'],
      result: 'next',
    },
    {
      verb: 'next',
      argv: [slug, '--cursor', String(cursor), '--note', 'fixture complete'],
      result: 'next',
    },
    {
      verb: 'await',
      argv: ['--cursor', String(cursor), '--question', 'What is the ruling?'],
      result: 'await',
    },
    {
      verb: 'await',
      argv: [slug, '--cursor', String(cursor), '--question', 'What is the ruling?'],
      result: 'await',
    },
    { verb: 'attach', argv: ['--cursor', String(cursor)], result: 'attach' },
    { verb: 'attach', argv: [slug, '--cursor', String(cursor)], result: 'attach' },
  ] as const

  const failures: string[] = []
  for (const row of rows) {
    db()
      .query(
        "UPDATE workflow_cursor SET ordinal=0,step_slug=?,state='running',closed='[]',question=NULL,enforcement='floors' WHERE number=?",
      )
      .run(currentStep, cursor)
    passEveryFloor()
    db().query('DELETE FROM workflow_step_text WHERE cursor_record_id=?').run(stored.record_id)
    const lines: string[] = []
    try {
      await workflowCommand(['workflow', row.verb, ...row.argv], presentation(lines), {
        json: true,
        stdinIsTTY: () => false,
        stdinText: async () => 'fixture workflow text',
      })
      if (row.result === 'step') {
        expect((JSON.parse(lines[0]!) as { slug: string }).slug).toBe(currentStep)
      } else if (row.result === 'attach') {
        expect(
          db().query('SELECT cursor_record_id,step_slug FROM workflow_step_text').get(),
        ).toEqual({ cursor_record_id: stored.record_id, step_slug: currentStep })
      } else {
        expect(
          db()
            .query('SELECT workflow_slug,state,ordinal FROM workflow_cursor WHERE number=?')
            .get(cursor),
        ).toEqual({
          workflow_slug: slug,
          state:
            row.result === 'next' ? TASK_FLOW_OPEN_STAGE_STATES[0] : TASK_FLOW_OPEN_STAGE_STATES[1],
          ordinal: row.result === 'next' ? 1 : 0,
        })
      }
    } catch (error) {
      failures.push(`${row.verb} ${row.argv.join(' ')}: ${String(error)}`)
    }
  }
  expect(failures).toEqual([])
})

test('a cursor checks only an explicitly requested space against its project', async () => {
  const project = 'cursor-space-owner'
  const home = newRecordId()
  const other = newRecordId()
  upsertProject({
    recordId: newRecordId(),
    name: project,
    path: process.cwd(),
    stack: 'bun',
    settings: {
      space: 'home',
      gate: 'bun run check',
      trunk: 'main',
      docs: { protocol: 'orch-docs' },
    },
  })
  const slug = 'cursor-space-flow'
  publishCursorWorkflow(slug, [
    { slug: 'default', title: 'Default', default: true, steps: ['verify'] },
  ])
  const opened = await composeWorkflowWithCursor(
    slug,
    project,
    'default',
    { key: 'DEV-3077-fixture' },
    { session: sessionId() },
    undefined,
    {},
    {},
  )
  const cursor = opened.cursor!.id
  const client = createMemoryRecordApiClient()
  let reads = 0
  installRecordApiClient({
    ...client,
    async whoami() {
      reads++
      return {
        ...(await client.whoami()),
        activeSpaceId: other,
        memberships: [
          { space_id: home, slug: 'home', permission: 'write' },
          { space_id: other, slug: 'other', permission: 'write' },
        ],
      }
    },
  })
  const read = () =>
    cursorCommandTarget(
      ['workflow', 'step'],
      cursor,
      { session: sessionId() },
      'workflow step',
      true,
    )
  const before = db().serialize()
  expect((await read()).project).toBe(project)
  expect(reads).toBe(0)
  expect((await withRequestedSpace('home', read)).project).toBe(project)
  await expect(withRequestedSpace('other', read)).rejects.toThrow('retry with --space home')
  expect(db().serialize()).toEqual(before)
})
