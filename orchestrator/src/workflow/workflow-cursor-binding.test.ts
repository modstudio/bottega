import type { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { testDatabaseFixture } from '../database/test-database.fixture.ts'
import { landingTreeCursorBindingWarning } from '../landing-tree/tree.ts'
import { productionStepCatalogue } from './step-catalogue.ts'
import { composeWorkflowWithCursor, nextWorkflowStep } from './workflow-cursor.ts'
import {
  bindCursorArguments,
  bindRecordedRunCursorArguments,
  bindTaskKeyWorktree,
  decideCursorBranchBinding,
} from './workflow-cursor-binding.ts'
import { listWorkflowCursors } from './workflow-cursor-list.ts'
import { selectWorkflowCursor } from './workflow-cursor-selection.ts'
import { cursorComposition, getWorkflowStepWithCursor } from './workflow-cursor-serve.ts'
import { closeStep, context, installEvidence, testPorts } from './workflow-cursor-test.fixture.ts'
import type { WorkflowLifecycleAttemptPorts } from './workflow-lifecycle-attempt.ts'
import { expandWorkflowSteps } from './workflow-step-sequences.ts'
import { seedCurrentWorkflowTreeFixture } from './workflow-store.fixture.ts'
import { changeBoundCursorArguments } from './workflow-tree-handles.ts'
import {
  getWorkflowStep,
  promoteWorkflowLocal,
  setWorkflowLocal,
  showResolvedWorkflow,
} from './workflows.ts'

const currentDatabase = testDatabaseFixture((d) =>
  seedCurrentWorkflowTreeFixture(d, ['explore', 'fix-defect'], 'DEV-2449 current workflow fixture'),
)

const lifecycleAttemptPorts: WorkflowLifecycleAttemptPorts = {
  getChange: async (id) => ({ id, epoch: 1 }) as never,
  attempts: async () => [],
  write: async () => {},
  recordFailure: () => {},
}

const selectWorkflowCursorByHandle = async (
  identity: { project?: string; workflow?: string },
  cursor: number,
  session: string | null | undefined,
  database: Database,
) => (await selectWorkflowCursor(identity, cursor, session, database))!

test('a switched cursor stores only its change identity for a tree', () => {
  const args = changeBoundCursorArguments(
    { key: 'DEV-2908', branch: 'DEV-2908-work', worktree: '/tmp/work' },
    '01990000-0000-7000-8000-000000002908',
  )
  expect(args).toEqual({
    key: 'DEV-2908',
    change: '01990000-0000-7000-8000-000000002908',
  })
  expect(args).not.toHaveProperty('branch')
  expect(args).not.toHaveProperty('worktree')
})

test('a change-bound cursor renders compose, step, next, and cursors from its tree', async () => {
  const d = currentDatabase()
  d.query('UPDATE project SET settings=? WHERE name=?').run(
    JSON.stringify({
      gate: 'bun run check',
      trunk: 'main',
      tracker: { protocol: 'hub' },
      docs: { protocol: 'orch-docs' },
      release: { rungs: [], mergeMethod: 'squash', requiredChecks: [] },
    }),
    'fixture',
  )
  const composed = await composeWorkflowWithCursor(
    'fix-defect',
    'fixture',
    'single',
    { key: 'DEV-2925' },
    { session: context.session, taskRecordId: 'task-DEV-2925' },
    d,
    {},
    { resolution: resolutionFor('fix-defect', 'single', d) },
  )
  const identity = { project: 'fixture', workflow: 'fix-defect' }
  const row = await selectWorkflowCursorByHandle(identity, composed.cursor!.id, context.session, d)
  expect(
    await bindCursorArguments({ cursorRecordId: row.record_id, change: 'change-2925' }, d),
  ).toEqual({ action: 'updated' })
  const rebound = await selectWorkflowCursorByHandle(
    identity,
    composed.cursor!.id,
    context.session,
    d,
  )
  const resolveChange = async () => ({
    branch: 'DEV-2925-work',
    worktree: '/trees/dev-2925',
  })

  expect((await cursorComposition(rebound, d, undefined, resolveChange)).arguments).toMatchObject({
    key: 'DEV-2925',
    branch: 'DEV-2925-work',
    worktree: '/trees/dev-2925',
  })
  const live = { resolution: resolutionFor('fix-defect', 'single', d) }
  expect(
    await getWorkflowStepWithCursor(
      'fix-defect',
      'fixture',
      rebound.step_slug,
      { key: 'DEV-2925', ...(await resolveChange()) },
      'single',
      { session: context.session, taskRecordId: 'task-DEV-2925' },
      d,
      live,
      rebound.id,
      undefined,
      undefined,
      resolveChange,
    ),
  ).toHaveProperty('cursor', rebound.id)
  const servedRow = await selectWorkflowCursorByHandle(identity, rebound.id, context.session, d)
  expect(JSON.parse(servedRow.args)).toEqual({ key: 'DEV-2925', change: 'change-2925' })
  const catalogue = productionStepCatalogue(d).definition
  d.run('UPDATE step_catalogue_version SET definition=? WHERE record_id=?', [
    JSON.stringify({
      ...catalogue,
      steps: catalogue.steps.map((step) =>
        step.slug === rebound.step_slug
          ? { ...step, body: 'Use {{branch}} in {{worktree}}.' }
          : step,
      ),
    }),
    rebound.catalogue_version_record_id!,
  ])
  const replacement = await getWorkflowStepWithCursor(
    'fix-defect',
    'fixture',
    rebound.step_slug,
    {},
    'single',
    { session: context.session, taskRecordId: 'task-DEV-2925' },
    d,
    live,
    rebound.id,
    undefined,
    undefined,
    async () => ({ branch: 'replacement', worktree: '/trees/replacement' }),
  )
  expect(replacement.body).toContain('Use replacement in /trees/replacement.')
  expect(await listWorkflowCursors({ project: 'fixture' }, d, resolveChange)).toContainEqual(
    expect.objectContaining({ id: rebound.id, next_slug: expect.any(String) }),
  )
  expect(
    (
      await composeWorkflowWithCursor(
        'fix-defect',
        'fixture',
        'single',
        { key: 'DEV-2925' },
        { session: context.session, taskRecordId: 'task-DEV-2925' },
        d,
        {},
        live,
        undefined,
        undefined,
        rebound.id,
        undefined,
        resolveChange,
      )
    ).cursor?.id,
  ).toBe(rebound.id)
  expect(
    (
      await nextWorkflowStep(
        await selectWorkflowCursorByHandle(identity, composed.cursor!.id, context.session, d),
        'fixture',
        { key: 'DEV-2925' },
        'step complete',
        { session: context.session, taskRecordId: 'task-DEV-2925' },
        d,
        installEvidence(d, 'fixture', 'fix-defect', 'single', { key: 'DEV-2925' }, context),
        testPorts,
        undefined,
        undefined,
        live,
        resolveChange,
        undefined,
        lifecycleAttemptPorts,
      )
    ).text,
  ).toBeString()

  await expect(
    getWorkflowStepWithCursor(
      'fix-defect',
      'fixture',
      rebound.step_slug,
      { key: 'DEV-2925', change: 'user-change' },
      'single',
      { session: context.session, taskRecordId: 'task-DEV-2925' },
      d,
      live,
      rebound.id,
      undefined,
      undefined,
      resolveChange,
    ),
  ).rejects.toThrow('has no argument "change"')
  await expect(
    getWorkflowStepWithCursor(
      'fix-defect',
      'fixture',
      rebound.step_slug,
      { key: 'DEV-UNBOUND', change: 'user-change' },
      'single',
      { session: 'other-session', taskRecordId: 'task-DEV-UNBOUND' },
      d,
      live,
      undefined,
      undefined,
      undefined,
      resolveChange,
    ),
  ).rejects.toThrow('has no argument "change"')
})

test('an unresolvable bound change reports missing handles and the change remedy', async () => {
  const d = currentDatabase()
  const slug = 'change-required-handles'
  const draft = setWorkflowLocal(
    slug,
    {
      title: 'Change required handles',
      description: 'Requires the tree handles resolved from a bound change.',
      arguments: [
        { name: 'key', required: true, description: 'Task key.' },
        { name: 'branch', required: true, description: 'Branch.' },
        { name: 'worktree', required: true, description: 'Worktree.' },
      ],
      modes: [{ slug: 'default', title: 'Default', default: true, steps: ['frame'] }],
    },
    'test fixture',
    'test',
    d,
  )
  promoteWorkflowLocal(slug, draft.n, 'test fixture', 'test', d)
  const live = { resolution: resolutionFor(slug, 'default', d) }
  const opened = await composeWorkflowWithCursor(
    slug,
    'fixture',
    'default',
    { key: 'DEV-2925', branch: 'DEV-2925-work', worktree: '/trees/dev-2925' },
    { session: context.session, taskRecordId: 'task-DEV-2925' },
    d,
    {},
    live,
  )
  const row = await selectWorkflowCursorByHandle(
    { project: 'fixture', workflow: slug },
    opened.cursor!.id,
    context.session,
    d,
  )
  await bindCursorArguments({ cursorRecordId: row.record_id, change: 'change-2925' }, d)
  await expect(
    getWorkflowStepWithCursor(
      slug,
      'fixture',
      'frame',
      { key: 'DEV-2925' },
      'default',
      { session: context.session, taskRecordId: 'task-DEV-2925' },
      d,
      live,
      row.id,
      undefined,
      undefined,
      async () => null,
    ),
  ).rejects.toThrow(
    `missing required arguments: branch, worktree\nbound change change-2925 has no tree resource; read its recorded remedy with ${PLATFORM_SLUG} change show DEV-2925`,
  )
  await expect(
    getWorkflowStepWithCursor(
      slug,
      'fixture',
      'frame',
      { key: 'DEV-2925' },
      'default',
      { session: context.session, taskRecordId: 'task-DEV-2925' },
      d,
      live,
      row.id,
      undefined,
      undefined,
      async () => {
        throw new Error('hosted record unavailable')
      },
    ),
  ).rejects.toThrow(
    `missing required arguments: branch, worktree\nbound change change-2925 could not be read from the hosted record; run ${PLATFORM_SLUG} record doctor, then retry`,
  )
})

function resolutionFor(workflow: string, modeSlug: string, d: ReturnType<typeof currentDatabase>) {
  const definition = showResolvedWorkflow(workflow, undefined, 'fixture', d).definition
  const mode = definition.modes.find(({ slug }) => slug === modeSlug)!
  const stepSlugs = expandWorkflowSteps(
    mode.steps,
    productionStepCatalogue(d).definition.sequences ?? [],
  )
  return {
    layers: [],
    steps: Object.fromEntries(
      stepSlugs.map((slug) => [slug, { value: 'auto' as const, scope: 'test' }]),
    ),
    rulings: { value: 'agent' as const, scope: 'test' },
    shipTo: { value: 'trunk' as const, scope: 'test' },
  }
}

describe('cursor branch binding decision', () => {
  test.each([
    ['fill', null, null, 'DEV-2449-new', { action: 'fill' }],
    ['no-op', 'DEV-2449-new', null, 'DEV-2449-new', { action: 'no-op' }],
    ['rebind', 'DEV-2449-old', null, 'DEV-2449-new', { action: 'rebind' }],
    ['refuse', 'DEV-2449-old', 2449, 'DEV-2449-new', { action: 'refuse', pullRequestNumber: 2449 }],
  ] as const)('%s', (_label, currentBranch, pullRequestNumber, runBranch, expected) => {
    expect(decideCursorBranchBinding({ currentBranch, pullRequestNumber, runBranch })).toEqual(
      expected,
    )
  })
})

test('a bound implement run makes every fix-defect step render and advances blast-radius', async () => {
  const d = currentDatabase()
  d.query('UPDATE project SET settings=? WHERE name=?').run(
    JSON.stringify({
      gate: 'bun run check',
      trunk: 'main',
      tracker: { protocol: 'hub' },
      docs: { protocol: 'orch-docs' },
      release: { rungs: [], mergeMethod: 'squash', requiredChecks: [] },
    }),
    'fixture',
  )
  const key = 'DEV-2449'
  const guardContext = { session: context.session, taskRecordId: `task-${key}` }
  const branch = 'DEV-2449-orch-guard'
  const worktree = '/tmp/dev-2449-orch-guard'
  const definition = showResolvedWorkflow('fix-defect', undefined, 'fixture', d).definition
  const mode = definition.modes.find(({ slug }) => slug === 'single')!
  const stepSlugs = expandWorkflowSteps(
    mode.steps,
    productionStepCatalogue(d).definition.sequences ?? [],
  )
  const resolution = {
    layers: [],
    steps: Object.fromEntries(
      stepSlugs.map((slug) => [slug, { value: 'auto' as const, scope: 'test' }]),
    ),
    rulings: { value: 'agent' as const, scope: 'test' },
    shipTo: { value: 'trunk' as const, scope: 'test' },
  }
  const composition = await composeWorkflowWithCursor(
    'fix-defect',
    'fixture',
    'single',
    { key },
    guardContext,
    d,
    {},
    { resolution },
  )
  const cursor = d
    .query<{ record_id: string }, [number]>('SELECT record_id FROM workflow_cursor WHERE number=?')
    .get(composition.cursor!.id)!
  const olderSameKeyRun = newRecordId()
  d.query(
    `INSERT INTO run
      (record_id,number,started_at,agent,job,prompt_sha,prompt_bytes,prompt_head,status,
       task_record_id,cursor_record_id,step_slug,branch,project_record_id)
     VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM run),'2026-11-17','codex','implement',
             'sha',1,'older same-key run','ok',?,?,?,? ,
             (SELECT record_id FROM project WHERE name='fixture'))`,
  ).run(
    olderSameKeyRun,
    guardContext.taskRecordId,
    cursor.record_id,
    'blast-radius',
    'DEV-2449-older',
  )
  expect(await bindRecordedRunCursorArguments(olderSameKeyRun, d)).toEqual({ action: 'updated' })
  expect(
    JSON.parse(
      d
        .query<{ args: string }, [string]>('SELECT args FROM workflow_cursor WHERE record_id=?')
        .get(cursor.record_id)!.args,
    ),
  ).toMatchObject({ branch: 'DEV-2449-older' })
  const run = newRecordId()
  d.query(
    `INSERT INTO run
      (record_id,number,started_at,agent,job,prompt_sha,prompt_bytes,prompt_head,status,
       cursor_record_id,step_slug,branch,worktree,project_record_id)
     VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM run),'2026-11-18','codex','implement',
             'sha',1,'guard','ok',?,?,?,?,(SELECT record_id FROM project WHERE name='fixture'))`,
  ).run(run, cursor.record_id, 'implement-fix', branch, worktree)

  expect(await bindRecordedRunCursorArguments(run, d)).toEqual({ action: 'updated' })
  expect(await bindRecordedRunCursorArguments(olderSameKeyRun, d)).toEqual({ action: 'no-op' })
  const args = JSON.parse(
    (
      d
        .query<{ args: string }, [string]>('SELECT args FROM workflow_cursor WHERE record_id=?')
        .get(cursor.record_id) as { args: string }
    ).args,
  ) as Record<string, string>
  expect(args).toMatchObject({ key, branch, worktree })
  for (const step of composition.steps) {
    expect(() =>
      getWorkflowStep('fix-defect', 'fixture', step.slug, args, d, { mode: 'single' }),
    ).not.toThrow()
  }

  const blastRadius = composition.steps.findIndex((step) => step.slug === 'blast-radius')
  const closed = composition.steps.slice(0, blastRadius).map((step, index) => ({
    n: index + 1,
    slug: step.slug,
    note: 'fixture prerequisite',
    at: '2026-11-18T14:00:00.000Z',
  }))
  d.query('UPDATE workflow_cursor SET ordinal=?,step_slug=?,closed=? WHERE record_id=?').run(
    blastRadius,
    'blast-radius',
    JSON.stringify(closed),
    cursor.record_id,
  )
  const advanced = await closeStep(
    'fix-defect',
    'fixture',
    'single',
    { key },
    'blast radius checked',
    guardContext,
    d,
  )
  expect(
    d.query('SELECT step_slug FROM workflow_cursor WHERE record_id=?').get(cursor.record_id),
  ).toEqual({ step_slug: 'review-lenses' })
  expect(advanced).toContain(branch)
  expect(advanced).not.toContain('unresolved workflow placeholder')

  const renamedBranch = `${branch}-renamed`
  d.query('UPDATE run SET branch=? WHERE record_id=?').run(renamedBranch, run)
  expect(await bindRecordedRunCursorArguments(run, d)).toEqual({ action: 'updated' })
  expect(
    JSON.parse(
      d
        .query<{ closed: string }, [string]>('SELECT closed FROM workflow_cursor WHERE record_id=?')
        .get(cursor.record_id)!.closed,
    ),
  ).toContainEqual(
    expect.objectContaining({
      event: 'argument-rebound',
      name: 'branch',
      oldValue: branch,
      newValue: renamedBranch,
    }),
  )

  d.query(
    `INSERT INTO landing_triage_snapshot
      (record_id,project,project_record_id,branch,tip,tree,pr_number,review_record_ids,patch_id,
       tier,lens_rounds,finding_count,at)
     VALUES (?,'fixture',(SELECT record_id FROM project WHERE name='fixture'),?,'abc','tree',2449,
             '[]','patch',1,1,0,'2026-11-18')`,
  ).run(newRecordId(), renamedBranch)
  const refusedBranch = `${branch}-after-pr`
  const reopenedWorktree = `${worktree}-reopened`
  d.query('UPDATE run SET branch=?,worktree=? WHERE record_id=?').run(
    refusedBranch,
    reopenedWorktree,
    run,
  )
  const refusal = await bindRecordedRunCursorArguments(run, d)
  expect(refusal).toMatchObject({ action: 'refused' })
  if (refusal.action === 'refused') {
    expect(refusal.warning).toContain('pull request #2449')
    expect(refusal.warning).toContain('workflow abandon fix-defect')
  }
  const refusedArgs = JSON.parse(
    d
      .query<{ args: string }, [string]>('SELECT args FROM workflow_cursor WHERE record_id=?')
      .get(cursor.record_id)!.args,
  ) as Record<string, string>
  expect(refusedArgs).toMatchObject({ branch: renamedBranch, worktree })
})

test('a bound read-only run leaves a keyed fix-defect cursor branch and worktree unchanged', async () => {
  const d = currentDatabase()
  d.query('UPDATE project SET settings=? WHERE name=?').run(
    JSON.stringify({
      gate: 'bun run check',
      trunk: 'main',
      tracker: { protocol: 'hub' },
      docs: { protocol: 'orch-docs' },
      release: { rungs: [], mergeMethod: 'squash', requiredChecks: [] },
    }),
    'fixture',
  )
  const key = 'DEV-2449'
  const originalBranch = 'DEV-2449-writer'
  const originalWorktree = '/tmp/dev-2449-writer'
  const definition = showResolvedWorkflow('fix-defect', undefined, 'fixture', d).definition
  const mode = definition.modes.find(({ slug }) => slug === 'single')!
  const stepSlugs = expandWorkflowSteps(
    mode.steps,
    productionStepCatalogue(d).definition.sequences ?? [],
  )
  const composition = await composeWorkflowWithCursor(
    'fix-defect',
    'fixture',
    'single',
    { key, branch: originalBranch, worktree: originalWorktree },
    { session: context.session, taskRecordId: `task-${key}` },
    d,
    {},
    {
      resolution: {
        layers: [],
        steps: Object.fromEntries(
          stepSlugs.map((slug) => [slug, { value: 'auto' as const, scope: 'test' }]),
        ),
        rulings: { value: 'agent', scope: 'test' },
        shipTo: { value: 'trunk', scope: 'test' },
      },
    },
  )
  const cursor = d
    .query<{ record_id: string }, [number]>('SELECT record_id FROM workflow_cursor WHERE number=?')
    .get(composition.cursor!.id)!
  const before = d
    .query<{ args: string; closed: string }, [string]>(
      'SELECT args,closed FROM workflow_cursor WHERE record_id=?',
    )
    .get(cursor.record_id)!
  const run = newRecordId()
  d.query(
    `INSERT INTO run
      (record_id,number,started_at,agent,job,prompt_sha,prompt_bytes,prompt_head,status,
       cursor_record_id,step_slug,branch,worktree,worktree_source,project_record_id)
     VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM run),'2026-11-18','codex','review-lens',
             'sha',1,'readonly guard','ok',?,?,?,?,'readonly_recipe',
             (SELECT record_id FROM project WHERE name='fixture'))`,
  ).run(run, cursor.record_id, 'review-lenses', 'DEV-2449-reader', '/tmp/dev-2449-reader')

  expect(await bindRecordedRunCursorArguments(run, d)).toEqual({ action: 'no-op' })
  expect(
    d.query('SELECT args,closed FROM workflow_cursor WHERE record_id=?').get(cursor.record_id),
  ).toEqual(before)
})

test('a writing run bound to explore skips undeclared branch and worktree handles', async () => {
  const d = currentDatabase()
  const composition = await composeWorkflowWithCursor(
    'explore',
    'fixture',
    'default',
    {},
    { session: context.session },
    d,
    {},
    { resolution: resolutionFor('explore', 'default', d) },
  )
  const cursor = d
    .query<{ record_id: string; args: string; closed: string }, [number]>(
      'SELECT record_id,args,closed FROM workflow_cursor WHERE number=?',
    )
    .get(composition.cursor!.id)!
  const run = newRecordId()
  d.query(
    `INSERT INTO run
      (record_id,number,started_at,agent,job,prompt_sha,prompt_bytes,prompt_head,status,
       cursor_record_id,step_slug,branch,worktree,project_record_id)
     VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM run),'2026-11-18','codex','implement',
             'sha',1,'explore guard','ok',?,?,?,?,(SELECT record_id FROM project WHERE name='fixture'))`,
  ).run(run, cursor.record_id, 'investigate', 'DEV-2449-explore', '/tmp/dev-2449-explore')

  expect(await bindRecordedRunCursorArguments(run, d)).toEqual({ action: 'no-op' })
  expect(
    d.query('SELECT args,closed FROM workflow_cursor WHERE record_id=?').get(cursor.record_id),
  ).toEqual({ args: cursor.args, closed: cursor.closed })
})

test('compose adopts the session single advanced keyless cursor without losing progress', async () => {
  const d = currentDatabase()
  const live = { resolution: resolutionFor('explore', 'default', d) }
  const opened = await composeWorkflowWithCursor(
    'explore',
    'fixture',
    'default',
    {},
    { session: context.session },
    d,
    {},
    live,
  )
  const recordId = d
    .query<{ record_id: string }, [number]>('SELECT record_id FROM workflow_cursor WHERE number=?')
    .get(opened.cursor!.id)!.record_id
  const closed = [{ n: 1, slug: opened.steps[0]!.slug, note: 'planned', at: '2026-11-20' }]
  d.query('UPDATE workflow_cursor SET ordinal=1,step_slug=?,closed=? WHERE record_id=?').run(
    opened.steps[1]!.slug,
    JSON.stringify(closed),
    recordId,
  )

  const adopted = await composeWorkflowWithCursor(
    'explore',
    'fixture',
    'default',
    { key: 'DEV-2532' },
    { session: context.session, taskRecordId: 'task-DEV-2532' },
    d,
    {},
    live,
  )

  expect(adopted.cursor!.id).toBe(opened.cursor!.id)
  expect(d.query('SELECT record_id,workflow_key,closed FROM workflow_cursor').get()).toEqual({
    record_id: recordId,
    workflow_key: 'DEV-2532',
    closed: JSON.stringify(closed),
  })
})

test('serve adopts one advanced keyless cursor in place for a non-hub tracker', async () => {
  const d = currentDatabase()
  d.query('UPDATE project SET settings=? WHERE name=?').run(
    JSON.stringify({
      gate: 'bun run check',
      trunk: 'develop',
      tracker: { protocol: 'workspace-mcp' },
      docs: { protocol: 'orch-docs' },
    }),
    'fixture',
  )
  const live = { resolution: resolutionFor('explore', 'default', d) }
  const opened = await composeWorkflowWithCursor(
    'explore',
    'fixture',
    'default',
    {},
    { session: context.session },
    d,
    {},
    live,
  )
  const recordId = d
    .query<{ record_id: string }, [number]>('SELECT record_id FROM workflow_cursor WHERE number=?')
    .get(opened.cursor!.id)!.record_id
  const closed = [{ n: 1, slug: opened.steps[0]!.slug, note: 'planned', at: '2026-11-20' }]
  const activeStep = opened.steps[1]!.slug
  d.query('UPDATE workflow_cursor SET ordinal=1,step_slug=?,closed=? WHERE record_id=?').run(
    activeStep,
    JSON.stringify(closed),
    recordId,
  )

  const served = await getWorkflowStepWithCursor(
    'explore',
    'fixture',
    activeStep,
    { key: 'DEV-2532' },
    'default',
    { session: context.session, taskRecordId: null },
    d,
    live,
  )

  expect(served.cursor).toBe(opened.cursor!.id)
  expect(d.query('SELECT count(*) AS count FROM workflow_cursor').get()).toEqual({ count: 1 })
  expect(d.query('SELECT record_id,workflow_key,closed FROM workflow_cursor').get()).toEqual({
    record_id: recordId,
    workflow_key: 'DEV-2532',
    closed: JSON.stringify(closed),
  })
})

test('implicit adoption refuses two keyless cursors and names each explicit remedy', async () => {
  const d = currentDatabase()
  const live = { resolution: resolutionFor('explore', 'default', d) }
  const first = await composeWorkflowWithCursor(
    'explore',
    'fixture',
    'default',
    {},
    { session: context.session },
    d,
    {},
    live,
  )
  const second = await composeWorkflowWithCursor(
    'explore',
    'fixture',
    'default',
    {},
    { session: context.session },
    d,
    {},
    live,
  )

  await expect(
    composeWorkflowWithCursor(
      'explore',
      'fixture',
      'default',
      { key: 'DEV-2532' },
      { session: context.session, taskRecordId: 'task-DEV-2532' },
      d,
      {},
      live,
    ),
  ).rejects.toThrow(
    `cursor ${first.cursor!.id}, unassigned, explore default, step 1 frame; rerun with --cursor ${first.cursor!.id} --project fixture\n` +
      `cursor ${second.cursor!.id}, unassigned, explore default, step 1 frame; rerun with --cursor ${second.cursor!.id} --project fixture`,
  )

  const adopted = await composeWorkflowWithCursor(
    'explore',
    'fixture',
    'default',
    { key: 'DEV-2532' },
    { session: context.session, taskRecordId: 'task-DEV-2532' },
    d,
    {},
    live,
    undefined,
    undefined,
    second.cursor!.id,
  )
  expect(adopted.cursor!.id).toBe(second.cursor!.id)
  expect(
    d.query('SELECT workflow_key FROM workflow_cursor WHERE number=?').get(second.cursor!.id),
  ).toEqual({ workflow_key: 'DEV-2532' })
})

test('serve by key reuses a keyed cursor with its stored required arguments', async () => {
  const d = currentDatabase()
  const slug = 'stored-required-argument'
  const draft = setWorkflowLocal(
    slug,
    {
      title: 'Stored required argument',
      description: 'Exercises keyed serve argument reuse.',
      arguments: [
        { name: 'key', required: true, description: 'Task key.' },
        { name: 'branch', required: true, description: 'Task branch.' },
      ],
      modes: [{ slug: 'default', title: 'Default', default: true, steps: ['frame'] }],
    },
    'test fixture',
    'test',
    d,
  )
  promoteWorkflowLocal(slug, draft.n, 'test fixture', 'test', d)
  const key = 'DEV-2532'
  const cursorContext = { session: context.session, taskRecordId: `task-${key}` }
  const opened = await composeWorkflowWithCursor(
    slug,
    'fixture',
    'default',
    { key, branch: 'DEV-2532-work' },
    cursorContext,
    d,
    {},
    { resolution: resolutionFor(slug, 'default', d) },
  )

  const served = await getWorkflowStepWithCursor(
    slug,
    'fixture',
    'frame',
    { key },
    'default',
    cursorContext,
    d,
    { resolution: resolutionFor(slug, 'default', d) },
  )

  expect(served.cursor).toBe(opened.cursor!.id)
  expect(d.query('SELECT count(*) AS count FROM workflow_cursor').get()).toEqual({ count: 1 })
  expect(
    JSON.parse(
      d
        .query<{ args: string }, [number]>('SELECT args FROM workflow_cursor WHERE number=?')
        .get(opened.cursor!.id)!.args,
    ),
  ).toEqual({ key, branch: 'DEV-2532-work' })
})

test('an unresolvable hub key refuses before adopting a keyless cursor', async () => {
  const d = currentDatabase()
  const live = { resolution: resolutionFor('explore', 'default', d) }
  const opened = await composeWorkflowWithCursor(
    'explore',
    'fixture',
    'default',
    {},
    { session: context.session },
    d,
    {},
    live,
  )

  await expect(
    composeWorkflowWithCursor(
      'explore',
      'fixture',
      'default',
      { key: 'DEV-MISSING' },
      { session: context.session, taskRecordId: null },
      d,
      {},
      live,
    ),
  ).rejects.toThrow(
    `task key DEV-MISSING names no task in hub; check it with \`${PLATFORM_SLUG} task show DEV-MISSING\` or file the task first`,
  )
  expect(
    d.query('SELECT workflow_key,args FROM workflow_cursor WHERE number=?').get(opened.cursor!.id),
  ).toEqual({ workflow_key: '', args: '{}' })
})

test('missing required key previews compose and refuses serve without opening a cursor', async () => {
  const d = currentDatabase()
  const slug = 'required-key-preview'
  const draft = setWorkflowLocal(
    slug,
    {
      title: 'Required key preview',
      description: 'Exercises required argument validation before cursor insertion.',
      arguments: [{ name: 'key', required: true, description: 'Task key.' }],
      modes: [{ slug: 'default', title: 'Default', default: true, steps: ['frame'] }],
    },
    'test fixture',
    'test',
    d,
  )
  promoteWorkflowLocal(slug, draft.n, 'test fixture', 'test', d)
  const before = d
    .query<{ count: number }, []>('SELECT count(*) AS count FROM workflow_cursor')
    .get()!
  const preview = await composeWorkflowWithCursor(
    slug,
    'fixture',
    'default',
    {},
    { session: context.session },
    d,
    {},
    { resolution: resolutionFor(slug, 'default', d) },
  )
  expect(preview.needs.arguments?.map(({ name }) => name)).toEqual(['key'])
  expect(d.query('SELECT count(*) AS count FROM workflow_cursor').get()).toEqual(before)

  await expect(
    getWorkflowStepWithCursor(
      slug,
      'fixture',
      'frame',
      {},
      'default',
      { session: context.session },
      d,
      { resolution: resolutionFor(slug, 'default', d) },
    ),
  ).rejects.toThrow('missing required arguments: key')
  expect(d.query('SELECT count(*) AS count FROM workflow_cursor').get()).toEqual(before)
})

describe('task-key worktree binding', () => {
  async function addCursor(d: ReturnType<typeof currentDatabase>, key: string) {
    d.query('UPDATE project SET settings=? WHERE name=?').run(
      JSON.stringify({
        gate: 'bun run check',
        trunk: 'main',
        tracker: { protocol: 'hub' },
        docs: { protocol: 'orch-docs' },
        release: { rungs: [], mergeMethod: 'squash', requiredChecks: [] },
      }),
      'fixture',
    )
    const composition = await composeWorkflowWithCursor(
      'fix-defect',
      'fixture',
      'single',
      { key },
      { session: context.session, taskRecordId: `task-${key}` },
      d,
      {},
      { resolution: resolutionFor('fix-defect', 'single', d) },
    )
    return d
      .query<{ record_id: string; number: number }, [number]>(
        'SELECT record_id,number FROM workflow_cursor WHERE number=?',
      )
      .get(composition.cursor!.id)!
  }

  test('none leaves cursor storage unchanged', async () => {
    const d = currentDatabase()
    expect(
      await bindTaskKeyWorktree(
        { project: 'fixture', key: 'DEV-NONE', worktree: '/tmp/dev-none' },
        d,
      ),
    ).toEqual({ action: 'none' })
    expect(d.query('SELECT count(*) AS count FROM workflow_cursor').get()).toEqual({ count: 0 })
  })

  test('bound stores the worktree on the only open cursor', async () => {
    const d = currentDatabase()
    const cursor = await addCursor(d, 'DEV-BOUND')
    d.run('UPDATE workflow_cursor SET args=? WHERE record_id=?', [
      JSON.stringify({ key: 'DEV-BOUND', branch: 'outside' }),
      cursor.record_id,
    ])
    expect(
      await bindTaskKeyWorktree(
        { project: 'fixture', key: 'DEV-BOUND', worktree: '/tmp/dev-bound', branch: 'checked-out' },
        d,
      ),
    ).toEqual({ action: 'bound' })
    expect(
      JSON.parse(
        d
          .query<{ args: string }, [string]>('SELECT args FROM workflow_cursor WHERE record_id=?')
          .get(cursor.record_id)!.args,
      ),
    ).toEqual({ key: 'DEV-BOUND', worktree: '/tmp/dev-bound' })
  })

  test.each(['run', 'landing tree', 'tree create'] as const)(
    '%s binding clears both cursor names',
    async (entry) => {
      const d = currentDatabase()
      const key = 'DEV-NEW-TREE'
      const change = 'confirmed-change'
      const worktree = '/trees/new'
      const cursor = await addCursor(d, key)
      d.run('UPDATE workflow_cursor SET args=? WHERE record_id=?', [
        JSON.stringify({ key, branch: 'outside', worktree: '/outside' }),
        cursor.record_id,
      ])
      if (entry === 'tree create') {
        expect(await bindTaskKeyWorktree({ project: 'fixture', key, worktree, change }, d)).toEqual(
          { action: 'bound' },
        )
      } else if (entry === 'landing tree') {
        expect(
          await landingTreeCursorBindingWarning(
            cursor.record_id,
            worktree,
            d,
            bindCursorArguments,
            change,
            'fixture',
          ),
        ).toBeUndefined()
      } else {
        const run = newRecordId()
        d.run(
          `INSERT INTO run
        (record_id,number,started_at,agent,job,status,project_record_id,cursor_record_id,prompt_sha,prompt_bytes,prompt_head)
        VALUES (?,1,?,'codex','implement','ok',(SELECT record_id FROM project WHERE name='fixture'),?,'sha',1,'fixture')`,
          [run, new Date().toISOString(), cursor.record_id],
        )
        expect(await bindRecordedRunCursorArguments(run, d, undefined, change)).toEqual({
          action: 'updated',
        })
      }
      const row = d
        .query<{ args: string }, [string]>('SELECT args FROM workflow_cursor WHERE record_id=?')
        .get(cursor.record_id)!
      expect(JSON.parse(row.args)).toEqual({ key, change })
    },
  )

  test('ambiguous stores no worktree on either open cursor', async () => {
    const d = currentDatabase()
    const cursor = await addCursor(d, 'DEV-AMBIGUOUS')
    const duplicate = newRecordId()
    d.query(
      `INSERT INTO workflow_cursor
       (record_id,number,project,project_record_id,workflow_slug,mode_slug,workflow_key,
        task_record_id,task_flow_record_id,instance_id,session_id,workflow_version_record_id,
        catalogue_version_record_id,args,autonomy,ordinal,step_slug,state,closed,question,total_steps,
        created_at,updated_at,enforcement,opened_machine_id,last_advanced_machine_id,revision)
       SELECT ?,number+1,project,project_record_id,workflow_slug,mode_slug,workflow_key,
        task_record_id,NULL,instance_id||'-duplicate',session_id,workflow_version_record_id,
        catalogue_version_record_id,args,autonomy,ordinal,step_slug,state,closed,question,total_steps,
        created_at,updated_at,enforcement,opened_machine_id,last_advanced_machine_id,revision
       FROM workflow_cursor WHERE record_id=?`,
    ).run(duplicate, cursor.record_id)

    expect(
      await bindTaskKeyWorktree(
        { project: 'fixture', key: 'DEV-AMBIGUOUS', worktree: '/tmp/dev-ambiguous' },
        d,
      ),
    ).toEqual({ action: 'ambiguous', cursors: [cursor.number, cursor.number + 1] })
    const args = d
      .query<{ args: string }, []>(
        "SELECT args FROM workflow_cursor WHERE workflow_key='DEV-AMBIGUOUS' ORDER BY number",
      )
      .all()
      .map(({ args }) => JSON.parse(args) as Record<string, string>)
    expect(args).toEqual([{ key: 'DEV-AMBIGUOUS' }, { key: 'DEV-AMBIGUOUS' }])
  })
})
