import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { AGENTS } from '../agent/agent-registry.ts'
import { db } from '../database/db.ts'
import {
  assertMigrationDispatchAllowed,
  clearMigrationDrain,
  recordMigrationDispatchRefusal,
  setMigrationDrain,
} from '../database/migration-drain.ts'
import { delegationMode } from '../jobs/delegation.ts'
import { job } from '../jobs/jobs.ts'
import { upsertProject } from '../project/projects.ts'
import { sha } from './prompt-sha.ts'
import { claimRun } from './run-claim.ts'
import { harnessHandoff } from './run-control.ts'
import { harnessAgent } from './run-harness-launch.ts'
import { runProjectAttribution } from './run-project-attribution.ts'
import { RUN_REFERENCE_REFUSAL } from './run-task-reference.ts'

test('an in-process harness claim records its prompt for handoff', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'harness-prompt-claim-'))
  try {
    const projectName = 'harness-prompt-fixture'
    upsertProject({ recordId: newRecordId(), name: projectName, path: runsDir })
    const settings = {
      'delegation.implement': 'external',
      'delegation.review': 'harness',
    } as const
    const requestedJob = job('review-lens')
    expect(delegationMode(requestedJob.needs, settings)).toBe('harness')

    const claimed = await claimRun({
      opts: { job: requestedJob.name },
      runsDir,
      stamp: 'harness-prompt-claim',
      name: 'harness',
      generatedSchema: null,
      originalPrompt: 'review the change',
      prompt: 'review the change',
      callerCwd: runsDir,
      seed: undefined,
      writesJob: false,
      repoJob: false,
      runProjectName: projectName,
      ...runProjectAttribution(projectName),
      reason: 'test',
      vendorSession: null,
      pack: null,
      mcpRequest: undefined,
      transportName: 'cli',
      a: harnessAgent(),
      mcpConnection: null,
      mcpMode: null,
      declaredDeliverables: [],
      timeoutMinutes: undefined,
      timeoutMs: 60_000,
      forbidsRepo: true,
      reviewTarget: null,
      implicitReview: { branch: null, findings: true },
      coverageBase: null,
      readOnlyBase: null,
      deferredCwdMcpPlan: [],
      usingMcp: false,
      startedByUserId: null,
      replySchemaName: 'WORKER_SCHEMA',
      carriedContext: { questionIds: [], attachmentWarnings: [] },
      endpointKeySource: 'project',
      credential: { credentialId: newRecordId(), payer: 'shared', binding: 'project' },
      assertDispatchAllowed: () => {},
    })

    expect(
      db()
        .query('SELECT prompt_path,prompt_sha,prompt_bytes FROM run WHERE record_id=?')
        .get(claimed.claim.id),
    ).toEqual({
      prompt_path: claimed.promptPath,
      prompt_sha: sha(claimed.prompt),
      prompt_bytes: Buffer.byteLength(claimed.prompt),
    })
    expect(harnessHandoff(db(), claimed.claim.id)).toEqual({
      run: claimed.claim.number,
      record_id: claimed.claim.id,
      prompt_path: join(dirname(claimed.promptPath), 'bound-prompt.txt'),
      working_directory: claimed.cwd,
      finish_command: `${PLATFORM_SLUG} run finish ${claimed.claim.id}`,
    })
  } finally {
    rmSync(runsDir, { recursive: true, force: true })
  }
})

test('a later claim records a UUID ruling identity and never resurrects a failed reservation', async () => {
  const root = addRun({ agent: 'codex', job: 'review-lens', status: 'asking' })
  const cursorRecordId = newRecordId()
  db()
    .query('UPDATE run SET cursor_record_id=?,step_slug=? WHERE record_id=?')
    .run(cursorRecordId, 'review', root)
  const reserved = addRun({ agent: '(pending)', job: 'review-lens', status: 'running' })
  db().query("UPDATE run SET review_role='round' WHERE record_id=?").run(reserved)
  const reservedRecordId = db()
    .query<{ record_id: string }, [string]>('SELECT record_id FROM run WHERE record_id=?')
    .get(reserved)!.record_id
  expect(reservedRecordId[14]).toBe('7')
  const carriedQuestionRecordId = (
    db()
      .query<{ record_id: string }, [string, string]>(
        `INSERT INTO question (number,record_id,run_record_id,asked_at,question)
         VALUES (1,?,?,'2026-10-14','Which?') RETURNING record_id`,
      )
      .get(newRecordId(), root) as { record_id: string }
  ).record_id
  const runsDir = mkdtempSync(join(tmpdir(), 'later-findings-claim-'))

  try {
    const claimInput: Parameters<typeof claimRun>[0] = {
      opts: {
        job: 'review-lens',
        reserveId: reserved,
        reviewRole: 'round',
        transport: 'cli',
        continuedWithFindings: true,
        resume: {
          kind: 'continue',
          parent: root,
          agent: 'codex',
          turn: 2,
          sessionId: null,
          worktree: null,
        },
      },
      runsDir,
      stamp: 'later-findings-claim',
      name: 'codex',
      generatedSchema: null,
      originalPrompt: 'review the change',
      prompt: 'review the change',
      callerCwd: runsDir,
      seed: undefined,
      writesJob: false,
      repoJob: false,
      runProjectName: null,
      ...runProjectAttribution(null),
      reason: 'test',
      vendorSession: null,
      pack: null,
      mcpRequest: undefined,
      transportName: 'cli',
      a: AGENTS.codex!,
      mcpConnection: null,
      mcpMode: null,
      declaredDeliverables: [],
      timeoutMinutes: undefined,
      timeoutMs: 60_000,
      forbidsRepo: true,
      reviewTarget: null,
      implicitReview: { branch: null, findings: true },
      coverageBase: null,
      readOnlyBase: null,
      deferredCwdMcpPlan: [],
      usingMcp: false,
      startedByUserId: null,
      replySchemaName: 'WORKER_SCHEMA',
      carriedContext: { questionIds: [carriedQuestionRecordId], attachmentWarnings: [] },
      endpointKeySource: 'project',
      credential: { credentialId: newRecordId(), payer: 'shared', binding: 'project' },
      assertDispatchAllowed: () => {},
    }
    await expect(
      claimRun({
        ...claimInput,
        opts: { job: 'review-lens' },
        stamp: 'unlinked-claim',
        carriedContext: { questionIds: [], attachmentWarnings: [] },
      }),
    ).rejects.toThrow(RUN_REFERENCE_REFUSAL)

    const projectRecordId = newRecordId()
    upsertProject({ recordId: projectRecordId, name: 'claim-fixture', path: runsDir })
    claimInput.runProjectName = 'claim-fixture'
    Object.assign(claimInput, runProjectAttribution('claim-fixture'))
    const claimed = await claimRun(claimInput)

    expect(claimed.claim.id).toBe(reserved)
    expect(
      db().query('SELECT transport_explicit FROM run WHERE record_id=?').get(claimed.claim.id),
    ).toEqual({ transport_explicit: 1 })
    expect(
      db().query('SELECT continued_with_findings FROM run WHERE record_id=?').get(claimed.claim.id),
    ).toEqual({ continued_with_findings: 1 })
    expect(
      db().query('SELECT review_role FROM run WHERE record_id=?').get(claimed.claim.id),
    ).toEqual({
      review_role: 'round',
    })
    expect(db().query('SELECT record_id FROM run WHERE record_id=?').get(claimed.claim.id)).toEqual(
      {
        record_id: reservedRecordId,
      },
    )
    expect(
      db().query('SELECT endpoint_key_source FROM run WHERE record_id=?').get(claimed.claim.id),
    ).toEqual({ endpoint_key_source: 'project' })
    expect(
      db()
        .query('SELECT credential_payer,credential_binding FROM run WHERE record_id=?')
        .get(claimed.claim.id),
    ).toEqual({ credential_payer: 'shared', credential_binding: 'project' })
    expect(
      db()
        .query('SELECT cursor_record_id,step_slug FROM run WHERE record_id=?')
        .get(claimed.claim.id),
    ).toEqual({ cursor_record_id: cursorRecordId, step_slug: 'review' })
    expect(
      db()
        .query<{ record_id: string }, [string]>(
          'SELECT record_id FROM run_carried_ruling WHERE run_record_id=?',
        )
        .get(claimed.claim.id)?.record_id,
    ).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)

    const inheritedProjectRoot = addRun({
      agent: 'codex',
      job: 'review-lens',
      status: 'asking',
      projectRecordId,
    })
    const derivedProjectTurn = await claimRun({
      ...claimInput,
      opts: {
        job: 'review-lens',
        resume: {
          kind: 'continue',
          parent: inheritedProjectRoot,
          agent: 'codex',
          turn: 2,
          sessionId: null,
          worktree: null,
        },
      },
      stamp: 'derived-project-turn',
      runProjectName: null,
      ...runProjectAttribution(null),
      precomputedLinks: null,
      carriedContext: { questionIds: [], attachmentWarnings: [] },
      implicitReview: { branch: null, findings: false },
    })
    expect(derivedProjectTurn.runProjectRecordId).toBe(projectRecordId)
    expect(
      db()
        .query('SELECT project_record_id FROM run WHERE record_id=?')
        .get(derivedProjectTurn.claim.id),
    ).toEqual({ project_record_id: projectRecordId })

    const implicit = await claimRun({
      ...claimInput,
      opts: { job: 'review-lens' },
      stamp: 'implicit-transport-claim',
      carriedContext: { questionIds: [], attachmentWarnings: [] },
    })
    expect(
      db().query('SELECT transport_explicit FROM run WHERE record_id=?').get(implicit.claim.id),
    ).toEqual({ transport_explicit: 0 })
    expect(
      db()
        .query('SELECT continued_with_findings FROM run WHERE record_id=?')
        .get(implicit.claim.id),
    ).toEqual({ continued_with_findings: 0 })
    expect(
      db()
        .query('SELECT cursor_record_id,step_slug FROM run WHERE record_id=?')
        .get(implicit.claim.id),
    ).toEqual({ cursor_record_id: null, step_slug: null })

    const boundFresh = await claimRun({
      ...claimInput,
      opts: {
        job: 'review-lens',
        lens: 'correctness',
        binding: { cursorRecordId, stepSlug: 'write' },
      },
      stamp: 'bound-fresh-claim',
      carriedContext: { questionIds: [], attachmentWarnings: [] },
      reviewTarget: { branch: 'DEV-2403-reviewed', commit: 'head', base: 'base' },
    })
    expect(
      db()
        .query('SELECT cursor_record_id,step_slug FROM run WHERE record_id=?')
        .get(boundFresh.claim.id),
    ).toEqual({ cursor_record_id: cursorRecordId, step_slug: 'write' })
    expect(
      db().query('SELECT lens,branch FROM run WHERE record_id=?').get(boundFresh.claim.id),
    ).toEqual({ lens: 'correctness', branch: 'DEV-2403-reviewed' })

    const harness = await claimRun({
      ...claimInput,
      opts: { job: 'review-lens' },
      stamp: 'harness-claim',
      name: 'harness',
      a: harnessAgent(),
      carriedContext: { questionIds: [], attachmentWarnings: [] },
    })
    expect(
      db()
        .query(
          'SELECT agent,executor,evidence_excluded,pid,agent_pid,harness_wall_bound_ms FROM run WHERE record_id=?',
        )
        .get(harness.claim.id),
    ).toEqual({
      agent: 'harness',
      executor: 'harness',
      evidence_excluded: null,
      pid: null,
      agent_pid: null,
      harness_wall_bound_ms: 60_000,
    })

    const refusedPrompt = 'migrating fresh claim'
    const refusalsBefore = db()
      .query<{ count: number }, []>(
        "SELECT count(*) count FROM contention WHERE resource_kind='store' AND resource_key='migration-drain' AND event_kind='refusal'",
      )
      .get()!.count
    setMigrationDrain(db(), '0155_rebuild', 'migrating', {
      pid: process.pid,
      startTime: null,
    })
    try {
      await expect(
        claimRun({
          ...claimInput,
          opts: { job: 'review-lens' },
          stamp: 'migrating-fresh-claim',
          prompt: refusedPrompt,
          originalPrompt: refusedPrompt,
          carriedContext: { questionIds: [], attachmentWarnings: [] },
          assertDispatchAllowed: () => assertMigrationDispatchAllowed(db(), false),
          recordDispatchRefusal: recordMigrationDispatchRefusal,
        }),
      ).rejects.toThrow(/while migrating/)
      expect(
        db().query('SELECT record_id FROM run WHERE prompt_head=?').get(refusedPrompt),
      ).toBeNull()
      expect(
        db()
          .query<{ count: number }, []>(
            "SELECT count(*) count FROM contention WHERE resource_kind='store' AND resource_key='migration-drain' AND event_kind='refusal'",
          )
          .get()!.count,
      ).toBe(refusalsBefore + 1)
    } finally {
      clearMigrationDrain(db())
    }

    const failedReservation = addRun({
      agent: '(pending)',
      job: 'review-lens',
      status: 'failed',
    })
    await expect(
      claimRun({
        ...claimInput,
        opts: { job: 'review-lens', reserveId: failedReservation },
        stamp: 'failed-reservation-claim',
        carriedContext: { questionIds: [], attachmentWarnings: [] },
      }),
    ).rejects.toThrow('is no longer claimable')
    expect(
      db().query('SELECT status, agent FROM run WHERE record_id=?').get(failedReservation),
    ).toEqual({ status: 'failed', agent: '(pending)' })

    const setupFailureRoot = addRun({ agent: 'codex', job: 'review-lens', status: 'asking' })
    const setupFailureTurn = addRun({
      agent: '(pending)',
      job: 'review-lens',
      status: 'running',
      parent: setupFailureRoot,
      turn: 2,
    })
    await expect(
      claimRun({
        ...claimInput,
        opts: {
          job: 'review-lens',
          reserveId: setupFailureTurn,
          resume: {
            kind: 'continue',
            parent: setupFailureRoot,
            agent: 'codex',
            turn: 2,
            sessionId: null,
            worktree: null,
          },
        },
        stamp: 'post-claim-setup-failure',
        carriedContext: { questionIds: [], attachmentWarnings: [] },
        deferredCwdMcpPlan: ['ensure-main-stack'],
      }),
    ).rejects.toThrow('deferred MCP main-stack step ran before project preflight')
    expect(
      db().query('SELECT status, failure_kind FROM run WHERE record_id=?').get(setupFailureTurn),
    ).toEqual({ status: 'failed', failure_kind: 'harness' })
    expect(
      db().query('SELECT status, failure_kind FROM run WHERE record_id=?').get(setupFailureRoot),
    ).toEqual({ status: 'failed', failure_kind: 'harness' })
    expect(
      db()
        .query("SELECT count(*) AS count FROM outbox WHERE kind='run' AND row_id=?")
        .get(setupFailureTurn),
    ).toEqual({ count: 1 })
  } finally {
    rmSync(runsDir, { recursive: true, force: true })
  }
})
