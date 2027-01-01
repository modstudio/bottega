import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { db } from '../database/db.ts'
import { job } from '../jobs/jobs.ts'
import { resolveLens } from '../lens/lenses.ts'
import { upsertProject } from '../project/projects.ts'
import { detach as detachRun } from '../run/run-dispatch.ts'
import { seedCurrentWorkflowTreeFixture } from '../workflow/workflow-store.fixture.ts'
import {
  composeDispatchPrompt,
  dispatchCommand,
  genericLensProfileNotices,
  lensDispatchNotices,
  reviewDetachFields,
  reviewMemoryBranch,
  reviewRoleForDispatch,
  taskKeyForDispatch,
  validateContinueBranchOptions,
} from './dispatch-commands.ts'
import { harnessCursorAdapter } from './keyed-run-cursor-admission-adapter.ts'

/** Give each test in the enclosing describe its own harness session, restoring the caller's value afterwards. */
function harnessSessionHooks(prefix: string): { session: string } {
  const state = { session: '' }
  let saved: string | undefined
  let savedProcessList: string | undefined
  beforeEach(() => {
    saved = process.env.CLAUDE_CODE_SESSION_ID
    savedProcessList = process.env.BOTTEGA_HEARTBEAT_PROCESS_LIST
    state.session = `${prefix}-${newRecordId()}`
    process.env.CLAUDE_CODE_SESSION_ID = state.session
    process.env.BOTTEGA_HEARTBEAT_PROCESS_LIST = `1 /tmp/orch-heartbeat.sh ${state.session}`
  })
  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CODE_SESSION_ID
    else process.env.CLAUDE_CODE_SESSION_ID = saved
    if (savedProcessList === undefined) delete process.env.BOTTEGA_HEARTBEAT_PROCESS_LIST
    else process.env.BOTTEGA_HEARTBEAT_PROCESS_LIST = savedProcessList
  })
  return state
}

describe('a keyed run-start dispatch under a held cursor writes its current step binding', () => {
  const harness = harnessSessionHooks('cursor-session')
  test('a keyed run-start dispatch under a held cursor writes its current step binding', async () => {
    const project = `cursor-binding-${newRecordId()}`
    const projectId = newRecordId()
    const cursorRecordId = newRecordId()
    const harnessSession = harness.session
    upsertProject({ recordId: projectId, name: project, path: import.meta.dir })
    db().exec('PRAGMA foreign_keys=OFF')
    db()
      .query(
        `INSERT INTO workflow_cursor
        (record_id,number,project,project_record_id,workflow_slug,mode_slug,workflow_key,instance_id,
         session_id,workflow_version_record_id,catalogue_version_record_id,args,ordinal,step_slug,state,
         closed,total_steps,created_at,updated_at,revision)
       VALUES (?,77123,?,?,'fix-defect','default','DEV-2496','',?, ?,?,'{}',3,'implement-fix',
               'running','[]',7,'2026-11-20','2026-11-20',1)`,
      )
      .run(cursorRecordId, project, projectId, harnessSession, newRecordId(), newRecordId())
    db().exec('PRAGMA foreign_keys=ON')
    const spawnCoordinator = (() => {
      const child = new EventEmitter() as EventEmitter & { pid: number; unref(): void }
      child.pid = process.pid
      child.unref = () => {}
      queueMicrotask(() => child.emit('spawn'))
      return child
    }) as never
    let runId: string | null = null
    try {
      await dispatchCommand(
        ['do', 'understand'],
        {
          has: (name) => ['key', 'porcelain'].includes(name),
          flag: (name) => (name === 'key' ? 'DEV-2496' : name === 'repo' ? project : undefined),
          values: () => [],
        },
        {
          usage: () => {
            throw new Error('unexpected usage')
          },
          doUsage: () => {
            throw new Error('unexpected do usage')
          },
          error: () => {},
          readPrompt: async () => 'Read the current implementation.',
          validateSchema: () => {},
          warnCallerDrift: () => {},
          warnTaskBranchBypass: () => {},
          resolveTaskBranchForDispatch: async () => null,
          checkoutHasUncommittedWork: () => false,
          resolveBase: (_cwd, base) => base,
          isWorktreeRelativeRef: () => false,
          implicitReviewWarning: () => 'unused',
          resolveReviewTarget: () => null,
          resolveCallerCheckout: () => ({
            callerCwd: import.meta.dir,
            launchCwd: import.meta.dir,
            notice: null,
          }),
          resolveDispatchOptions: async () => ({
            agent: 'harness',
            agentExplicit: true,
            transport: 'cli',
            transportExplicit: false,
            avoid: [],
            distinctModels: [],
            mcp: undefined,
            agentHarness: null,
          }),
          harnessCursorAdapter,
          lookupTaskKey: async () => ({ state: 'found' }),
          lookupChangeTaskKey: async () => 'DEV-unused',
          conflictingChangeTaskKeyRefusal: () => 'unused',
          recordRunWarning: () => {},
          earlierReviewRejections: noEarlierReviewRejections,
          reviewLensInputs: noLensInputs,
          detach: async (jobName, prompt, _wait, spec) => {
            runId = await detachRun(jobName, prompt, spec, 'harness', spawnCoordinator)
            return runId
          },
          follow: async () => {},
          runNumber: () => 1,
          detachedResult: () => {},
        },
      )
      expect(runId).not.toBeNull()
      expect(
        db().query('SELECT cursor_record_id,step_slug FROM run WHERE record_id=?').get(runId!),
      ).toEqual({ cursor_record_id: cursorRecordId, step_slug: 'implement-fix' })
    } finally {
      if (runId) db().query("UPDATE run SET status='stopped' WHERE record_id=?").run(runId)
    }
  })
})

test('an unbound keyed harness dispatch refuses before detach', async () => {
  const project = `cursor-admission-${newRecordId()}`
  upsertProject({ recordId: newRecordId(), name: project, path: import.meta.dir })
  let detached = false

  await expect(
    dispatchCommand(
      ['do', 'implement'],
      {
        has: (name) => name === 'key',
        flag: (name) => (name === 'key' ? 'DEV-2293' : name === 'repo' ? project : undefined),
        values: () => [],
      },
      {
        resolveDispatchOptions: async () => ({
          agent: undefined,
          agentExplicit: false,
          transport: 'cli',
          transportExplicit: false,
          avoid: [],
          distinctModels: [],
          mcp: undefined,
          agentHarness: null,
        }),
        resolveCallerCheckout: () => ({
          callerCwd: '/tmp',
          launchCwd: '/tmp',
          notice: null,
        }),
        resolveTaskBranchForDispatch: async () => null,
        harnessCursorAdapter: () => ({
          harnessSession: 'session-fixture',
          passUnbound: () => null,
          readOpenCursors: async () => [],
        }),
        detach: async () => {
          detached = true
          return newRecordId()
        },
      } as never,
    ),
  ).rejects.toThrow('harness session session-fixture does not hold an open workflow cursor')

  expect(detached).toBe(false)
})

function seedTrialProject() {
  const database = db()
  seedCurrentWorkflowTreeFixture(database, ['work'], 'dispatch opens work fixture', import.meta.dir)
  database.run(
    `UPDATE project SET settings=json_set(settings,'$.flowTrial',json('true'),'$.trunk','main') WHERE name='fixture'`,
  )
}

function seedLegacyCursor(project: string, session: string) {
  const projectId = newRecordId()
  upsertProject({ recordId: projectId, name: project, path: import.meta.dir })
  const cursorRecordId = newRecordId()
  const database = db()
  database.exec('PRAGMA foreign_keys=OFF')
  database.run(
    `INSERT INTO workflow_cursor
      (record_id,number,project,project_record_id,workflow_slug,mode_slug,workflow_key,instance_id,
       session_id,workflow_version_record_id,catalogue_version_record_id,args,ordinal,step_slug,state,
       closed,total_steps,created_at,updated_at,revision)
     VALUES (?,77124,?,?,'explore','default','','',?,?,?,'{}',1,'explore',
             'running','[]',1,'2026-11-21','2026-11-21',1)`,
    [cursorRecordId, project, projectId, session, newRecordId(), newRecordId()],
  )
  database.exec('PRAGMA foreign_keys=ON')
  return cursorRecordId
}

describe('an unkeyed dispatch carries cursor binding separately from spec provenance', () => {
  const harness = harnessSessionHooks('keyless-cursor-session')
  test.each([false, true])(
    'unkeyed dispatch binds its workflow step with flow trial %s',
    async (trial) => {
      const project = trial ? 'fixture' : `keyless-cursor-admission-${newRecordId()}`
      const cursorRecordId = trial ? seedTrialProject() : seedLegacyCursor(project, harness.session)
      const detached: Array<{
        jobName: string
        binding: unknown
        specFromWorkflowStep: boolean | undefined
      }> = []
      const flags = {
        has: (name: string) => name === 'porcelain',
        flag: (name: string) => (name === 'repo' ? project : undefined),
        values: () => [],
      }
      const presentation = {
        usage: () => {
          throw new Error('unexpected usage')
        },
        doUsage: () => {
          throw new Error('unexpected do usage')
        },
        error: () => {},
        readPrompt: async () => 'Inspect the current implementation.',
        validateSchema: () => {},
        warnCallerDrift: () => {},
        warnTaskBranchBypass: () => {},
        resolveTaskBranchForDispatch: async () => null,
        checkoutHasUncommittedWork: () => false,
        resolveBase: (_cwd: string, base: string) => base,
        isWorktreeRelativeRef: () => false,
        implicitReviewWarning: () => 'unused',
        resolveReviewTarget: () => null,
        resolveCallerCheckout: () => ({
          callerCwd: import.meta.dir,
          launchCwd: import.meta.dir,
          notice: null,
        }),
        resolveDispatchOptions: async () => ({
          agent: 'harness',
          agentExplicit: true,
          transport: 'cli' as const,
          transportExplicit: false,
          avoid: [],
          distinctModels: [],
          mcp: undefined,
          agentHarness: null,
        }),
        harnessCursorAdapter,
        lookupTaskKey: async () => ({ state: 'found' as const }),
        lookupChangeTaskKey: async () => 'DEV-unused',
        conflictingChangeTaskKeyRefusal: () => 'unused',
        recordRunWarning: () => {},
        earlierReviewRejections: noEarlierReviewRejections,
        reviewLensInputs: noLensInputs,
        detach: async (
          jobName: string,
          _prompt: string,
          _wait: boolean,
          spec: { binding?: unknown; specFromWorkflowStep?: boolean },
        ) => {
          detached.push({
            jobName,
            binding: spec.binding,
            specFromWorkflowStep: spec.specFromWorkflowStep,
          })
          return newRecordId()
        },
        follow: async () => {},
        runNumber: () => 1,
        detachedResult: () => {},
      }

      await expect(
        dispatchCommand(['do', 'implement'], flags, presentation as never),
      ).rejects.toThrow(
        trial
          ? 'workflow compose work --project fixture --mode feature'
          : 'has no task key and this job writes the repository',
      )
      expect(detached).toEqual([])

      await dispatchCommand(['do', 'understand'], flags, presentation as never)
      const opened = trial
        ? db()
            .query<{ id: string }, [string]>(
              'SELECT id FROM lifecycle_change WHERE owner_session=? AND outcome IS NULL',
            )
            .get(harness.session)
        : null
      expect(detached).toEqual([
        {
          jobName: 'understand',
          binding: {
            cursorRecordId: trial ? opened!.id : cursorRecordId,
            stepSlug: trial ? 'frame' : 'explore',
          },
          specFromWorkflowStep: false,
        },
      ])

      const callerBinding = { cursorRecordId: newRecordId(), stepSlug: 'compose-spec' }
      await dispatchCommand(['do', 'understand'], flags, presentation as never, callerBinding)
      expect(detached.at(-1)).toEqual({
        jobName: 'understand',
        binding: callerBinding,
        specFromWorkflowStep: true,
      })
    },
  )
})

test('a keyed refusal passed through the entry detaches and records its warning on the run', async () => {
  const project = `cursor-override-${newRecordId()}`
  upsertProject({ recordId: newRecordId(), name: project, path: import.meta.dir })
  const runId = newRecordId()
  const detached: string[] = []
  const warnings: Array<{ runId: string; warning: string }> = []

  await dispatchCommand(
    ['do', 'understand'],
    {
      has: (name) => ['key', 'porcelain'].includes(name),
      flag: (name) => (name === 'key' ? 'DEV-2293' : name === 'repo' ? project : undefined),
      values: () => [],
    },
    {
      usage: () => {
        throw new Error('unexpected usage')
      },
      doUsage: () => {
        throw new Error('unexpected do usage')
      },
      error: () => {},
      readPrompt: async () => 'Survey this task.',
      validateSchema: () => {},
      warnCallerDrift: () => {},
      warnTaskBranchBypass: () => {},
      resolveTaskBranchForDispatch: async () => null,
      checkoutHasUncommittedWork: () => false,
      resolveBase: (_cwd, base) => base,
      isWorktreeRelativeRef: () => false,
      implicitReviewWarning: () => 'unused',
      resolveReviewTarget: () => null,
      resolveCallerCheckout: () => ({
        callerCwd: import.meta.dir,
        launchCwd: import.meta.dir,
        notice: null,
      }),
      resolveDispatchOptions: async () => ({
        agent: undefined,
        agentExplicit: false,
        transport: 'cli',
        transportExplicit: false,
        avoid: [],
        distinctModels: [],
        mcp: undefined,
        agentHarness: null,
      }),
      harnessCursorAdapter: () => ({
        harnessSession: 'session-fixture',
        passUnbound: (subject) => `passed ${subject.id} through the entry`,
        readOpenCursors: async () => [],
      }),
      lookupTaskKey: async () => ({ state: 'found' }),
      lookupChangeTaskKey: async () => 'DEV-unused',
      conflictingChangeTaskKeyRefusal: () => 'unused',
      recordRunWarning: (recordedRunId, warning) =>
        warnings.push({ runId: recordedRunId, warning }),
      earlierReviewRejections: noEarlierReviewRejections,
      reviewLensInputs: noLensInputs,
      detach: async () => {
        detached.push(runId)
        return runId
      },
      follow: async () => {},
      runNumber: () => 1,
      detachedResult: () => {},
    },
  )

  expect(detached).toEqual([runId])
  expect(warnings).toEqual([
    {
      runId,
      warning: 'passed DEV-2293 through the entry',
    },
  ])
})

const noEarlierReviewRejections = () => ({
  project: '',
  branch: null,
  branchLineage: [],
  rows: [],
})
const noLensInputs = async () => ({
  taskTextInput: 'unavailable: test has no task' as const,
  rulingsInput: null,
  taskText: '',
  rulings: '',
})

test('a keyless run naming a lifecycle change dispatches with the change task key', async () => {
  const project = `change-key-${newRecordId()}`
  const change = newRecordId()
  upsertProject({ recordId: newRecordId(), name: project, path: import.meta.dir })
  let dispatchedKey: string | undefined

  await dispatchCommand(
    ['do', 'understand'],
    {
      has: (name) => ['change', 'porcelain'].includes(name),
      flag: (name) => (name === 'change' ? change : name === 'repo' ? project : undefined),
      values: () => [],
    },
    {
      usage: () => {
        throw new Error('unexpected usage')
      },
      doUsage: () => {
        throw new Error('unexpected do usage')
      },
      error: () => {},
      readPrompt: async () => 'Survey this task.',
      validateSchema: () => {},
      warnCallerDrift: () => {},
      warnTaskBranchBypass: () => {},
      resolveTaskBranchForDispatch: async () => null,
      checkoutHasUncommittedWork: () => false,
      resolveBase: (_cwd, base) => base,
      isWorktreeRelativeRef: () => false,
      implicitReviewWarning: () => 'unused',
      resolveReviewTarget: () => null,
      resolveCallerCheckout: () => ({
        callerCwd: import.meta.dir,
        launchCwd: import.meta.dir,
        notice: null,
      }),
      resolveDispatchOptions: async () => ({
        agent: undefined,
        agentExplicit: false,
        transport: 'cli',
        transportExplicit: false,
        avoid: [],
        distinctModels: [],
        mcp: undefined,
        agentHarness: null,
      }),
      harnessCursorAdapter: () => ({
        harnessSession: null,
        passUnbound: () => null,
        readOpenCursors: async () => [],
      }),
      lookupTaskKey: async () => ({ state: 'found' }),
      lookupChangeTaskKey: async (_project, id) => (id === change ? 'DEV-3009' : 'DEV-unused'),
      conflictingChangeTaskKeyRefusal: () => 'unused',
      recordRunWarning: () => {},
      earlierReviewRejections: noEarlierReviewRejections,
      reviewLensInputs: noLensInputs,
      detach: async (_job, _prompt, _wait, spec) => {
        dispatchedKey = spec.key
        return newRecordId()
      },
      follow: async () => {},
      runNumber: () => 1,
      detachedResult: () => {},
    },
    { cursorRecordId: newRecordId(), stepSlug: 'implement' },
  )

  expect(dispatchedKey).toBe('DEV-3009')
})

test('a lifecycle change and explicit key must name the same task', async () => {
  const change = newRecordId()
  const conflictRefusal = (id: string, changeKey: string, key: string) =>
    `--change ${id} names task ${changeKey}, but --key names task ${key}; cleared by: drop --key, or pass --key ${changeKey}`
  await expect(
    taskKeyForDispatch(
      { project: PLATFORM_SLUG, key: 'DEV-3008', change },
      async () => 'DEV-3009',
      conflictRefusal,
    ),
  ).rejects.toThrow(
    `--change ${change} names task DEV-3009, but --key names task DEV-3008; cleared by: drop --key, or pass --key DEV-3009`,
  )
  await expect(
    taskKeyForDispatch(
      { project: PLATFORM_SLUG, key: 'DEV-3009', change },
      async () => 'DEV-3009',
      conflictRefusal,
    ),
  ).resolves.toBe('DEV-3009')
})

test('findings dispatch leaves the default role to run dispatch unless explicitly supplementary', () => {
  expect(reviewRoleForDispatch(true, false)).toBeUndefined()
  expect(reviewRoleForDispatch(true, true)).toBe('supplementary')
  expect(reviewRoleForDispatch(false, false)).toBeUndefined()
  expect(() => reviewRoleForDispatch(false, true)).toThrow(
    '--supplementary is only valid for findings-producing jobs',
  )
})

test('generic lens resolution names the stack-profile write command', () => {
  const notices = genericLensProfileNotices(resolveLens('correctness', null), 'node')
  expect(notices).toEqual([
    expect.stringContaining(
      `lens correctness uses generic framework body; write the stack profile with: ${PLATFORM_SLUG} review lens profile set correctness --axis framework --name node`,
    ),
  ])
})

test('unknown catalogue lens notice is omitted for the free-form inline job', () => {
  expect(
    lensDispatchNotices({
      jobName: 'review-lens-inline',
      lens: 'project-specific-review',
      resolved: null,
      stack: 'node',
    }),
  ).toEqual([])
})

test('explicit --review target keys memory independently of the caller checkout branch', () => {
  const resolved = { branch: 'DEV-1373-target', commit: 'a'.repeat(40), base: 'b'.repeat(40) }

  expect(reviewMemoryBranch('main', resolved.branch)).toBe('DEV-1373-target')
  expect(reviewMemoryBranch('DEV-1373-caller', null)).toBe('DEV-1373-caller')
})

test('review detach fields carry one resolved target or preserve an unresolved raw ref', () => {
  const resolved = { branch: 'DEV-2031-target', commit: 'a'.repeat(40), base: 'b'.repeat(40) }

  expect(reviewDetachFields('5c156c96b', resolved)).toEqual({
    review: '5c156c96b',
    resolvedReviewTarget: resolved,
  })
  expect(reviewDetachFields('DEV-2031-target', null)).toEqual({
    review: 'DEV-2031-target',
    resolvedReviewTarget: undefined,
  })
})

test('explicit branch continuation is limited to keyed implement and fix without base', () => {
  expect(() =>
    validateContinueBranchOptions('implement', 'DEV-1843-a', 'main', 'DEV-1843'),
  ).toThrow('--continue cannot be combined with --base')
  expect(() =>
    validateContinueBranchOptions('review-lens', 'DEV-1843-a', undefined, 'DEV-1843'),
  ).toThrow('--continue is only valid for the implement and fix jobs')
  expect(() => validateContinueBranchOptions('fix', 'DEV-1843-a', undefined, undefined)).toThrow(
    '--continue requires --key',
  )
})

test('an empty implementation spec is refused', async () => {
  await expect(
    composeDispatchPrompt({
      presentation: {
        readPrompt: async () => '   ',
        earlierReviewRejections: noEarlierReviewRejections,
        reviewLensInputs: noLensInputs,
      },
      project: null,
      requested: job('implement'),
      lens: undefined,
      cwd: '/fixture',
      reviewBranch: null,
    }),
  ).rejects.toThrow('empty prompt')
})
