import type { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { testDatabaseFixture } from '../database/test-database.fixture.ts'
import {
  productionStepCatalogue,
  promoteStepCatalogueLocal,
  setStepCatalogueLocal,
} from './step-catalogue.ts'
import { composeWorkflowWithCursor } from './workflow-cursor.ts'
import { bindCursorArguments } from './workflow-cursor-binding.ts'
import { getWorkflowStepWithCursor } from './workflow-cursor-serve.ts'
import { selectAndNextWorkflowStep as nextWorkflowStep } from './workflow-cursor-test.fixture.ts'
import type { WorkflowLifecycleAttemptPorts } from './workflow-lifecycle-attempt.ts'
import { seedWorkflows } from './workflow-seeds.ts'
import { installWorkflowStoreFixture } from './workflow-store.fixture.ts'
import { promoteWorkflowLocal, setWorkflowLocal } from './workflows.ts'

const context = { session: 'flow-session', taskRecordId: 'task-DEV-1422' }
const args = { key: 'DEV-1422' }
const testPorts = {
  readTask: (key: string) => ({
    key,
    updatedAt: null,
    status: 'done' as const,
    statusCategory: 'done' as const,
    commentIds: [],
  }),
  resolveCheckout: () => ({
    project: 'fixture',
    branch: 'work',
    checkoutPath: '/tmp/work',
    headIsTipOrAncestor: true,
    landingBranch: 'main',
  }),
  viewPullRequest: () => ({
    state: 'MERGED',
    mergedAt: '2026-10-20',
    headRefName: 'work',
    baseRefName: 'main',
    url: 'https://github.com/acme/app/pull/1',
  }),
  resolveTreeCommit: () => 'abc',
}

const lifecycleAttemptPorts: WorkflowLifecycleAttemptPorts = {
  getChange: async (id) => ({ id, epoch: 1 }) as never,
  attempts: async () => [],
  write: async () => {},
  recordFailure: () => {},
}

const database = testDatabaseFixture((d) => {
  seedWorkflows(d)
  installWorkflowStoreFixture(d)
  d.query('INSERT INTO project (record_id,name,path,stack,settings) VALUES (?,?,?,?,?)').run(
    newRecordId(),
    'fixture',
    '/fixture',
    'bun',
    JSON.stringify({
      gate: 'bun run check',
      trunk: 'main',
      docs: { protocol: 'orch-docs' },
      tracker: { protocol: 'hub' },
    }),
  )
})

function installConditionalFixture(
  d: Database,
  slug: string,
  conditionalSteps: string[],
  tail: string[] = ['complete'],
): void {
  const current = productionStepCatalogue(d).definition
  const catalogue = setStepCatalogueLocal(
    {
      ...current,
      steps: [
        ...current.steps,
        {
          slug: 'flow-choice',
          lifecycle: 'implement',
          title: 'Choose the flow',
          stage: 'review',
          body: 'Choose the recorded outcome.',
          floor: ['recorded-artifact'],
          outcomes: ['needed', 'clear'],
          jobs: [],
          actions: [],
          autonomy: 'auto',
          needs: [],
        },
      ],
    },
    'conditional cursor fixture',
    'test',
    d,
  )
  promoteStepCatalogueLocal(catalogue.n, 'publish', 'test', d)
  const draft = setWorkflowLocal(
    slug,
    {
      title: 'Conditional fixture',
      description: 'Exercises conditional cursor flow.',
      arguments: [{ name: 'key', required: true, description: 'Task key.' }],
      modes: [
        {
          slug: 'default',
          title: 'Default',
          default: true,
          steps: [
            'flow-choice',
            ...conditionalSteps.map((step) => ({
              step,
              when: { step: 'flow-choice', outcome: ['needed'] },
            })),
            ...tail,
          ],
        },
      ],
    },
    'conditional cursor fixture',
    'test',
    d,
  )
  promoteWorkflowLocal(slug, draft.n, 'publish', 'test', d)
}

async function closeChoice(d: Database, slug: string, outcome?: string): Promise<string> {
  const probe = d
    .query<{ number: number }, [string]>(
      `INSERT INTO probe (record_id,number,command,cwd,head_commit,exit_code,output_tail,created_at)
       VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM probe),'["true"]','/tmp','abc',0,'','2026-10-20') RETURNING number`,
    )
    .get(newRecordId())!.number
  return nextWorkflowStep(
    slug,
    'fixture',
    'default',
    args,
    'selected',
    context,
    d,
    { artifacts: [`probe:${probe}`] },
    testPorts,
    undefined,
    undefined,
    outcome,
  )
}

async function open(
  d: Database,
  slug: string,
  openArgs: Record<string, string> = args,
): Promise<void> {
  await composeWorkflowWithCursor(slug, 'fixture', 'default', openArgs, context, d, {}, {})
}

function installConditionalPointerFixture(d: Database): void {
  installConditionalFixture(d, 'conditional-pointer-catalogue', [])
  const draft = setWorkflowLocal(
    'conditional-pointer',
    {
      title: 'Conditional pointer fixture',
      description: 'Places an unconditional step before a conditional entry.',
      arguments: [{ name: 'key', required: true, description: 'Task key.' }],
      modes: [
        {
          slug: 'default',
          title: 'Default',
          default: true,
          steps: [
            'flow-choice',
            'score',
            { step: 'complete', when: { step: 'flow-choice', outcome: ['needed'] } },
            'ship-triage',
          ],
        },
      ],
    },
    'conditional pointer fixture',
    'test',
    d,
  )
  promoteWorkflowLocal('conditional-pointer', draft.n, 'publish', 'test', d)
}

test('a keyed cursor cannot finish until its live writing run is terminal', async () => {
  const d = database()
  installConditionalFixture(d, 'finish-live-writer', [], [])
  await open(d, 'finish-live-writer')
  const project = d
    .query<{ record_id: string }, []>("SELECT record_id FROM project WHERE name='fixture'")
    .get()!.record_id
  const run = d
    .query<{ record_id: string }, (string | number | null)[]>(
      `INSERT INTO run
        (record_id,number,started_at,agent,job,repo,project_record_id,prompt_sha,prompt_bytes,prompt_head,status,launch_key,session_id)
       VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM run),'2026-11-17','codex','implement','fixture',?,'sha',1,'build','running',?,?)
       RETURNING record_id`,
    )
    .get(newRecordId(), project, args.key, context.session)!.record_id

  await expect(closeChoice(d, 'finish-live-writer', 'clear')).rejects.toThrow(
    'workflow handoff <next>',
  )
  d.query("UPDATE run SET status='ok' WHERE record_id=?").run(run)
  await expect(closeChoice(d, 'finish-live-writer', 'clear')).resolves.toContain('finished')
})

describe('conditional workflow cursor advance', () => {
  test('a step declaring outcomes refuses a close without one', async () => {
    const d = database()
    installConditionalFixture(d, 'conditional-required', ['score'])
    await open(d, 'conditional-required')
    await expect(closeChoice(d, 'conditional-required')).rejects.toThrow(
      'requires --outcome <slug>; allowed values: needed, clear',
    )
  })

  test('an unmet condition records a skip and serves the next eligible step', async () => {
    const d = database()
    installConditionalFixture(d, 'conditional-skip', ['score'])
    await open(d, 'conditional-skip')
    expect(await closeChoice(d, 'conditional-skip', 'clear')).toContain(
      'Flow so far: flow-choice=clear, score=skipped',
    )
    const row = d.query('SELECT ordinal,step_slug,closed FROM workflow_cursor').get() as {
      ordinal: number
      step_slug: string
      closed: string
    }
    expect(row).toMatchObject({ ordinal: 2, step_slug: 'complete' })
    expect(JSON.parse(row.closed)).toEqual([
      expect.objectContaining({ slug: 'flow-choice', outcome: 'clear' }),
      expect.objectContaining({
        slug: 'score',
        skipped: { step: 'flow-choice', outcome: ['needed'] },
      }),
    ])
    expect(
      (
        await getWorkflowStepWithCursor(
          'conditional-skip',
          'fixture',
          'score',
          args,
          'default',
          context,
          d,
          {},
        )
      ).slug,
    ).toBe('complete')
  })

  test('a met condition serves the conditional step', async () => {
    const d = database()
    installConditionalFixture(d, 'conditional-met', ['score'])
    await open(d, 'conditional-met')
    expect(await closeChoice(d, 'conditional-met', 'needed')).toContain('Score every lens.')
    expect(d.query('SELECT ordinal,step_slug FROM workflow_cursor').get()).toEqual({
      ordinal: 1,
      step_slug: 'score',
    })
  })

  test('a step pointer names the same eligible composed step that next serves', async () => {
    const d = database()
    installConditionalPointerFixture(d)
    await open(d, 'conditional-pointer')

    const score = await closeChoice(d, 'conditional-pointer', 'clear')
    expect(score).toContain('that serves step 4 ship-triage')
    await closeChoice(d, 'conditional-pointer')
    expect(d.query('SELECT ordinal,step_slug FROM workflow_cursor').get()).toEqual({
      ordinal: 3,
      step_slug: 'ship-triage',
    })
  })

  test('a served step pointer names the later eligible composed step', async () => {
    const d = database()
    installConditionalPointerFixture(d)
    await open(d, 'conditional-pointer')
    await closeChoice(d, 'conditional-pointer', 'clear')

    const served = await getWorkflowStepWithCursor(
      'conditional-pointer',
      'fixture',
      'score',
      args,
      'default',
      context,
      d,
      {},
    )
    expect(served.next).toMatchObject({ n: 4, slug: 'ship-triage' })
  })

  test('a chain of two unmet conditions skips both', async () => {
    const d = database()
    installConditionalFixture(d, 'conditional-chain', ['score', 'ship-triage'])
    await open(d, 'conditional-chain')
    await closeChoice(d, 'conditional-chain', 'clear')
    const row = d.query('SELECT ordinal,step_slug,closed FROM workflow_cursor').get() as {
      ordinal: number
      step_slug: string
      closed: string
    }
    expect(row).toMatchObject({ ordinal: 3, step_slug: 'complete' })
    expect(
      JSON.parse(row.closed).filter((entry: { skipped?: unknown }) => entry.skipped),
    ).toHaveLength(2)
  })

  test('skipping conditional steps off the end finishes the cursor', async () => {
    const d = database()
    installConditionalFixture(d, 'conditional-end', ['score'], [])
    await open(d, 'conditional-end')
    expect(await closeChoice(d, 'conditional-end', 'clear')).toContain(
      'is finished: 2 steps closed',
    )
    expect(d.query('SELECT state FROM workflow_cursor').get()).toEqual({
      state: 'done',
    })
  })
})

const flowStep = (slug: string, extra: Record<string, unknown> = {}) => ({
  slug,
  lifecycle: 'implement' as const,
  title: slug,
  stage: 'review' as const,
  body: `${slug} body.`,
  floor: ['recorded-artifact'],
  jobs: [],
  actions: [],
  autonomy: 'auto' as const,
  needs: [],
  ...extra,
})

function installFlowFixture(
  d: Database,
  slug: string,
  extraSteps: ReturnType<typeof flowStep>[],
  modeSteps: Array<string | { step: string; when: { step: string; outcome: string[] } }>,
): void {
  const current = productionStepCatalogue(d).definition
  const catalogue = setStepCatalogueLocal(
    { ...current, steps: [...current.steps, ...extraSteps] },
    'flow-state cursor fixture',
    'test',
    d,
  )
  promoteStepCatalogueLocal(catalogue.n, 'publish', 'test', d)
  const draft = setWorkflowLocal(
    slug,
    {
      title: 'Flow-state fixture',
      description: 'Exercises ruling outcomes and re-entry.',
      arguments: [{ name: 'key', required: true, description: 'Task key.' }],
      modes: [{ slug: 'default', title: 'Default', default: true, steps: modeSteps }],
    },
    'flow-state cursor fixture',
    'test',
    d,
  )
  promoteWorkflowLocal(slug, draft.n, 'publish', 'test', d)
}

async function closeStep(
  d: Database,
  slug: string,
  outcome: string | undefined,
  ruling?: number,
  extra: { review?: string } = {},
  callArgs: Record<string, string> = args,
  resolveChange?: () => Promise<{ branch: string | null; worktree: string | null } | null>,
  lifecyclePorts?: WorkflowLifecycleAttemptPorts,
): Promise<string> {
  const probe = d
    .query<{ number: number }, [string]>(
      `INSERT INTO probe (record_id,number,command,cwd,head_commit,exit_code,output_tail,created_at)
       VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM probe),'["true"]','/tmp','abc',0,'','2026-10-20') RETURNING number`,
    )
    .get(newRecordId())!.number
  return nextWorkflowStep(
    slug,
    'fixture',
    'default',
    callArgs,
    'selected',
    context,
    d,
    {
      artifacts: [`probe:${probe}`],
      ...(ruling === undefined ? {} : { ruling }),
      ...extra,
    },
    testPorts,
    undefined,
    undefined,
    outcome,
    undefined,
    resolveChange,
    undefined,
    lifecyclePorts,
  )
}

function boundRuling(d: Database, answeredAt = new Date(Date.now() + 1000).toISOString()): number {
  const row = d
    .query<
      {
        record_id: string
        ordinal: number
        step_slug: string
        workflow_key: string
      },
      []
    >('SELECT record_id,ordinal,step_slug,workflow_key FROM workflow_cursor')
    .get()!
  return d
    .query<{ number: number }, (string | number | null)[]>(
      `INSERT INTO question
        (number,record_id,workflow_cursor_record_id,workflow_key,asked_at,question,asked_via,answered_at,answer,
         workflow_step_ordinal,workflow_step_slug)
       VALUES ((SELECT COALESCE(MAX(number),0)+1 FROM question),?,?,?,?,?,'workflow',?,'yes',?,?)
       RETURNING number`,
    )
    .get(
      newRecordId(),
      row.record_id,
      row.workflow_key,
      answeredAt,
      'floor ruling?',
      answeredAt,
      row.ordinal + 1,
      row.step_slug,
    )!.number
}

function setLastReentryAt(d: Database, at: string): void {
  const row = d.query<{ closed: string }, []>('SELECT closed FROM workflow_cursor').get()!
  const closed = JSON.parse(row.closed) as Array<{
    reentered?: unknown
    at: string
  }>
  const last = closed.findLast((entry) => entry.reentered)
  if (!last) throw new Error('expected a re-entry close')
  last.at = at
  d.query('UPDATE workflow_cursor SET closed=?').run(JSON.stringify(closed))
}

function insertGradedReview(d: Database): string {
  const project = (
    d
      .query<{ id: string }, [string]>('SELECT record_id AS id FROM project WHERE name=?')
      .get('fixture') as { id: string }
  ).id
  const key = (
    d.query<{ workflow_key: string }, []>('SELECT workflow_key FROM workflow_cursor').get() as {
      workflow_key: string
    }
  ).workflow_key
  const runId = d
    .query<{ id: string }, (string | number | null)[]>(
      `INSERT INTO run (record_id,number,started_at,agent,job,repo,project_record_id,prompt_sha,prompt_bytes,prompt_head,status,exit_code,launch_key,task_record_id,branch,session_id)
       VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM run),'2026-10-20','codex','implement','fixture',?,'sha',1,'p','ok',0,?,? ,null,?)
       RETURNING record_id AS id`,
    )
    .get(newRecordId(), project, key, context.taskRecordId, context.session)!.id
  const reviewId = newRecordId()
  d.query(
    `INSERT INTO review (record_id,number,recorded_at,project_record_id)
     VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM review),'2026-10-20',?)`,
  ).run(reviewId, project)
  d.query(
    `INSERT INTO review_lens (record_id,review_record_id,run_record_id,lens,agent,standards_read,files_covered,commands_run,could_not_verify,reproduced,coverage,limits,overlap)
     VALUES (?,?,?,'correctness','codex','[]','[]','[]','[]','all','adequate','named','unique')`,
  ).run(newRecordId(), reviewId, runId)
  return String(
    (
      d
        .query<{ number: number }, [string]>('SELECT number FROM review WHERE record_id=?')
        .get(reviewId) as { number: number }
    ).number,
  )
}

describe('ruling outcomes and bounded re-entry', () => {
  test('a persisted close remains visible when the active step fails to render', async () => {
    const d = database()
    const current = productionStepCatalogue(d).definition
    const catalogue = setStepCatalogueLocal(
      {
        ...current,
        steps: [
          ...current.steps,
          flowStep('repro-first'),
          flowStep('repro-second', { body: `${PLATFORM_SLUG} tree remove {{worktree}}` }),
        ],
      },
      'render failure cursor fixture',
      'test',
      d,
    )
    promoteStepCatalogueLocal(catalogue.n, 'publish', 'test', d)
    const workflow = setWorkflowLocal(
      'render-failure-after-close',
      {
        title: 'Render failure fixture',
        description: 'Exercises a render failure after a persisted close.',
        arguments: [
          { name: 'key', required: true, description: 'Task key.' },
          { name: 'branch', required: true, description: 'Branch name.' },
          { name: 'worktree', required: true, description: 'Worktree path.' },
        ],
        modes: [
          {
            slug: 'default',
            title: 'Default',
            default: true,
            steps: ['repro-first', 'repro-second'],
          },
        ],
      },
      'render failure cursor fixture',
      'test',
      d,
    )
    promoteWorkflowLocal('render-failure-after-close', workflow.n, 'publish', 'test', d)
    await open(d, 'render-failure-after-close', {
      ...args,
      branch: 'work',
      worktree: '/trees/work',
    })
    const cursor = d
      .query<{ record_id: string }, []>('SELECT record_id FROM workflow_cursor')
      .get()!
    await bindCursorArguments({ cursorRecordId: cursor.record_id, change: 'change-1422' }, d)

    await expect(
      closeStep(
        d,
        'render-failure-after-close',
        undefined,
        undefined,
        {},
        args,
        async () => null,
        lifecycleAttemptPorts,
      ),
    ).rejects.toThrow(
      'Step 1 repro-first closed. Step 2 repro-second is now active.\n' +
        'missing required arguments: branch, worktree\n' +
        `bound change change-1422 has no tree resource; read its recorded remedy with ${PLATFORM_SLUG} change show DEV-1422\n` +
        `Fetch the now-active step with: ${PLATFORM_SLUG} workflow step render-failure-after-close repro-second --mode default --cursor 1 --project fixture --arg key=DEV-1422`,
    )
    expect(d.query('SELECT ordinal,step_slug FROM workflow_cursor').get()).toEqual({
      ordinal: 1,
      step_slug: 'repro-second',
    })
  })

  test('a mixed command-exit step refuses a failed exec and closes on a successful exec', async () => {
    const d = database()
    installFlowFixture(
      d,
      'command-close',
      [flowStep('command', { floor: ['command-exit', 'recorded-artifact'] })],
      ['command'],
    )
    await open(d, 'command-close')
    const recordExec = (exitCode: number) =>
      d
        .query<{ number: number }, (string | number)[]>(
          `INSERT INTO probe
            (record_id,number,command,cwd,head_commit,exit_code,output_tail,session_id,created_at,kind)
           VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM probe),?,'/tmp','abc',?,'','flow-session','9999-01-01','exec') RETURNING number`,
        )
        .get(newRecordId(), JSON.stringify([PLATFORM_SLUG, 'pr', 'create']), exitCode)!.number
    const close = async (id: number) =>
      nextWorkflowStep(
        'command-close',
        'fixture',
        'default',
        args,
        'opened pull request',
        context,
        d,
        { artifacts: [`exec:${id}`] },
        testPorts,
      )

    const failed = recordExec(1)
    await expect(close(failed)).rejects.toThrow(
      `command-exit floor expects exit code 0, but evidence exec:${failed} command \`${PLATFORM_SLUG} pr create\` exited 1; close with the outcome configured for exit code 1, or record a command that exits 0 with \`${PLATFORM_SLUG} workflow exec -- <command>\` and pass the new exec id`,
    )
    expect(await close(recordExec(0))).toContain('is finished: 1 steps closed')
  })

  test('a command-exit step applies the exit code declared for the chosen outcome', async () => {
    const install = async (d: Database, slug: string) => {
      installFlowFixture(
        d,
        slug,
        [
          flowStep('merge-pr', {
            floor: ['command-exit', 'recorded-artifact'],
            outcomes: ['merged', 'merged-with-residue'],
            expectedExitCodes: { merged: 0, 'merged-with-residue': 20 },
          }),
        ],
        ['merge-pr'],
      )
      await open(d, slug)
    }
    const recordExec = (d: Database, exitCode: number) =>
      d
        .query<{ number: number }, (string | number)[]>(
          `INSERT INTO probe
            (record_id,number,command,cwd,head_commit,exit_code,output_tail,session_id,created_at,kind)
           VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM probe),?,'/tmp','abc',?,'','flow-session','9999-01-01','exec') RETURNING number`,
        )
        .get(newRecordId(), JSON.stringify([PLATFORM_SLUG, 'pr', 'merge']), exitCode)!.number
    const close = async (d: Database, slug: string, id: number, outcome: string) =>
      nextWorkflowStep(
        slug,
        'fixture',
        'default',
        args,
        'merged pull request',
        context,
        d,
        { artifacts: [`exec:${id}`] },
        testPorts,
        undefined,
        undefined,
        outcome,
      )

    const residue = database()
    await install(residue, 'merge-residue')
    const exit20 = recordExec(residue, 20)
    await expect(close(residue, 'merge-residue', exit20, 'merged')).rejects.toThrow(
      `command-exit floor expects exit code 0, but evidence exec:${exit20}`,
    )
    expect(await close(residue, 'merge-residue', exit20, 'merged-with-residue')).toContain(
      'is finished: 1 steps closed',
    )

    for (const outcome of ['merged', 'merged-with-residue']) {
      const failed = database()
      const slug = `merge-failed-${outcome}`
      await install(failed, slug)
      const exit1 = recordExec(failed, 1)
      const expected = outcome === 'merged' ? 0 : 20
      await expect(close(failed, slug, exit1, outcome)).rejects.toThrow(
        `command-exit floor expects exit code ${expected}, but evidence exec:${exit1}`,
      )
    }
  })

  test('a ruling outcome refuses without a ruling and closes with one', async () => {
    const d = database()
    installFlowFixture(
      d,
      'ruling-outcome',
      [
        flowStep('flow-triage', {
          outcomes: ['fix', 'clear'],
          rulingOutcomes: ['fix'],
        }),
        flowStep('flow-done'),
      ],
      ['flow-triage', 'flow-done'],
    )
    await open(d, 'ruling-outcome')
    await expect(closeStep(d, 'ruling-outcome', 'fix')).rejects.toThrow(/floor ruling is unmet/)
    expect(await closeStep(d, 'ruling-outcome', 'fix', boundRuling(d))).toContain('flow-done body.')
  })

  test('a non-ruling outcome closes on ordinary floors', async () => {
    const d = database()
    installFlowFixture(
      d,
      'ordinary-outcome',
      [
        flowStep('flow-triage', {
          outcomes: ['fix', 'clear'],
          rulingOutcomes: ['fix'],
        }),
        flowStep('flow-done'),
      ],
      ['flow-triage', 'flow-done'],
    )
    await open(d, 'ordinary-outcome')
    expect(await closeStep(d, 'ordinary-outcome', 'clear')).toContain('flow-done body.')
  })

  test('the first re-entry moves back, records pass 2, and a clean outcome advances', async () => {
    const d = database()
    installFlowFixture(
      d,
      'reentry-once',
      [
        flowStep('flow-start'),
        flowStep('flow-apply', {
          outcomes: ['changed', 'clean'],
          reenter: { to: 'flow-start', outcome: 'changed' },
        }),
        flowStep('flow-done'),
      ],
      ['flow-start', 'flow-apply', 'flow-done'],
    )
    await open(d, 'reentry-once')
    await closeStep(d, 'reentry-once', undefined)
    const first = await closeStep(d, 'reentry-once', 'changed')
    expect(first).toContain('Flow so far: Pass 2')
    expect(d.query('SELECT ordinal,step_slug FROM workflow_cursor').get()).toEqual({
      ordinal: 0,
      step_slug: 'flow-start',
    })
    const closed = JSON.parse(
      (
        d.query('SELECT closed FROM workflow_cursor').get() as {
          closed: string
        }
      ).closed,
    )
    expect(closed.at(-1)).toMatchObject({
      slug: 'flow-apply',
      outcome: 'changed',
      reentered: { to: 'flow-start', pass: 2 },
    })
    await closeStep(d, 'reentry-once', undefined)
    expect(await closeStep(d, 'reentry-once', 'clean')).toContain('flow-done body.')
    expect(d.query('SELECT ordinal,step_slug FROM workflow_cursor').get()).toEqual({
      ordinal: 2,
      step_slug: 'flow-done',
    })
  })

  test('a second re-entry without a ruling is refused and with a ruling re-enters', async () => {
    const d = database()
    installFlowFixture(
      d,
      'reentry-bound',
      [
        flowStep('flow-start'),
        flowStep('flow-apply', {
          outcomes: ['changed', 'clean'],
          reenter: { to: 'flow-start', outcome: 'changed' },
        }),
        flowStep('flow-done'),
      ],
      ['flow-start', 'flow-apply', 'flow-done'],
    )
    await open(d, 'reentry-bound')
    await closeStep(d, 'reentry-bound', undefined)
    await closeStep(d, 'reentry-bound', 'changed')
    await closeStep(d, 'reentry-bound', undefined)
    await expect(closeStep(d, 'reentry-bound', 'changed')).rejects.toThrow(
      /automatic re-entry bound is reached/,
    )
    await expect(closeStep(d, 'reentry-bound', 'changed')).rejects.toThrow(/workflow await/)
    await expect(closeStep(d, 'reentry-bound', 'changed')).rejects.toThrow(
      /non-re-entering outcome/,
    )
    await expect(
      closeStep(d, 'reentry-bound', 'changed', undefined, {
        review: insertGradedReview(d),
      }),
    ).rejects.toThrow(/automatic re-entry bound is reached/)
    setLastReentryAt(d, '2026-01-01T00:00:00.000Z')
    const rulingN = boundRuling(d, '2026-01-01T00:00:01.000Z')
    const second = await closeStep(d, 'reentry-bound', 'changed', rulingN)
    expect(second).toContain('Flow so far: Pass 3')
    expect(d.query('SELECT ordinal,step_slug FROM workflow_cursor').get()).toEqual({
      ordinal: 0,
      step_slug: 'flow-start',
    })
    await closeStep(d, 'reentry-bound', undefined)
    await expect(closeStep(d, 'reentry-bound', 'changed', rulingN)).rejects.toThrow(
      /automatic re-entry bound is reached/,
    )
    const third = await closeStep(d, 'reentry-bound', 'changed', boundRuling(d))
    expect(third).toContain('Flow so far: Pass 4')
    expect(d.query('SELECT ordinal,step_slug FROM workflow_cursor').get()).toEqual({
      ordinal: 0,
      step_slug: 'flow-start',
    })
    const closed = JSON.parse(
      (
        d.query('SELECT closed FROM workflow_cursor').get() as {
          closed: string
        }
      ).closed,
    )
    expect(closed.filter((entry: { reentered?: unknown }) => entry.reentered)).toEqual([
      expect.objectContaining({ reentered: { to: 'flow-start', pass: 2 } }),
      expect.objectContaining({ reentered: { to: 'flow-start', pass: 3 } }),
      expect.objectContaining({ reentered: { to: 'flow-start', pass: 4 } }),
    ])
  })
})

test('a bound change closes only after workflow finish, and failure keeps the cursor finished', async () => {
  const d = database()
  const slug = 'finish-bound-change'
  installFlowFixture(d, slug, [flowStep('first'), flowStep('last')], ['first', 'last'])
  await open(d, slug)
  const cursor = d.query<{ record_id: string }, []>('SELECT record_id FROM workflow_cursor').get()!
  await bindCursorArguments({ cursorRecordId: cursor.record_id, change: 'change-1422' }, d)
  const states: unknown[] = []
  const probe = d
    .query<{ number: number }, [string]>(
      `INSERT INTO probe (record_id,number,command,cwd,head_commit,exit_code,output_tail,created_at)
       VALUES (?,1,'["true"]','/tmp','abc',0,'','2026-10-20') RETURNING number`,
    )
    .get(newRecordId())!
  const advance = () =>
    nextWorkflowStep(
      slug,
      'fixture',
      'default',
      args,
      'closed the step',
      {
        ...context,
        closeCursorChange: async (id) => {
          states.push({ id, cursor: d.query('SELECT state FROM workflow_cursor').get() })
          throw new Error('close route unavailable')
        },
      },
      d,
      { artifacts: [`probe:${probe.number}`] },
      testPorts,
      undefined,
      undefined,
      undefined,
      undefined,
      async () => null,
      { read: async () => ({ met: true, description: 'implementation complete', remedy: '' }) },
      lifecycleAttemptPorts,
    )
  await advance()
  expect(states).toEqual([])
  const result = await advance()
  expect(states).toEqual([{ id: 'change-1422', cursor: { state: 'done' } }])
  expect(result).toContain(`retry ${PLATFORM_SLUG} change close DEV-1422`)
  expect(d.query('SELECT state FROM workflow_cursor').get()).toEqual({ state: 'done' })
})
