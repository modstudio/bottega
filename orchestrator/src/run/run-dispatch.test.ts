import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { setMachineValue } from '../../../shared/machine-config.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { gitRepository } from '../../test/fixtures/offline-branch-landing.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { addRun, dir } from '../../test/fixtures/store.ts'
import { db } from '../database/db.ts'
import { clearMigrationDrain, setMigrationDrain } from '../database/migration-drain.ts'
import { doCommand } from '../dispatch/dispatch-cli-service.ts'
import { upsertProject } from '../project/projects.ts'
import { run } from './run.ts'
import { RUNS_DIR, writeDispatchState } from './run-artifacts.ts'
import { detach, spawnCwd } from './run-dispatch.ts'
import { RUN_REFERENCE_REFUSAL } from './run-task-reference.ts'

const originalExecPath = process.env.BOTTEGA_EXEC_PATH
const originalDepth = process.env.BOTTEGA_DEPTH
const originalConfigHome = process.env.BOTTEGA_CONFIG_HOME
const originalSession = process.env.CLAUDE_CODE_SESSION_ID
const originalHeartbeatProcessList = process.env.BOTTEGA_HEARTBEAT_PROCESS_LIST
const temporary: string[] = []
beforeEach(() => {
  upsertProject({ recordId: newRecordId(), name: 'dispatch-fixture', path: dir })
  upsertProject({
    recordId: newRecordId(),
    name: 'dispatch-repo-fixture',
    path: import.meta.dir,
    settings: { trunk: 'main' },
  })
})
afterEach(() => {
  mock.restore()
  if (originalExecPath === undefined) delete process.env.BOTTEGA_EXEC_PATH
  else process.env.BOTTEGA_EXEC_PATH = originalExecPath
  if (originalDepth === undefined) delete process.env.BOTTEGA_DEPTH
  else process.env.BOTTEGA_DEPTH = originalDepth
  if (originalConfigHome === undefined) delete process.env.BOTTEGA_CONFIG_HOME
  else process.env.BOTTEGA_CONFIG_HOME = originalConfigHome
  if (originalSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID
  else process.env.CLAUDE_CODE_SESSION_ID = originalSession
  if (originalHeartbeatProcessList === undefined) delete process.env.BOTTEGA_HEARTBEAT_PROCESS_LIST
  else process.env.BOTTEGA_HEARTBEAT_PROCESS_LIST = originalHeartbeatProcessList
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})

test('detach dispatches without an armed heartbeat', async () => {
  delete process.env.BOTTEGA_DEPTH
  process.env.CLAUDE_CODE_SESSION_ID = 'dispatch-heartbeat-session'
  process.env.BOTTEGA_HEARTBEAT_PROCESS_LIST = ''
  const prompt = 'unarmed heartbeat dispatch fixture'

  await expect(detach('summarize', prompt, { cwd: '/unregistered' })).rejects.toThrow(
    RUN_REFERENCE_REFUSAL,
  )

  expect(db().query('SELECT 1 FROM run WHERE prompt_head=?').get(prompt)).toBeNull()
})

test('detach refuses at install level record before reserving or spawning', async () => {
  const configHome = mkdtempSync(join(tmpdir(), 'dispatch-level-'))
  temporary.push(configHome)
  process.env.BOTTEGA_CONFIG_HOME = configHome
  setMachineValue('machine.level', 'record')
  let spawned = false
  const prompt = 'record level dispatch refusal fixture'

  await expect(
    detach('implement', prompt, { cwd: dir }, undefined, (() => {
      spawned = true
      throw new Error('must not spawn')
    }) as never),
  ).rejects.toThrow(
    `cannot start implement: this machine's install level is record, and starting a run needs worker agents; cleared by: ${PLATFORM_SLUG} machine setup --level full`,
  )

  expect(spawned).toBe(false)
  expect(db().query('SELECT 1 FROM run WHERE prompt_head=?').get(prompt)).toBeNull()
})

test('detached MCP preflight ensures the declared project stack before probing', async () => {
  upsertProject({
    recordId: newRecordId(),
    name: 'detached-mcp-stack-fixture',
    path: import.meta.dir,
    settings: { mainStack: { consumers: ['mcp'], requiredServices: ['db'] } },
  })
  const dockerCalls: string[][] = []
  const originalSpawnSync = Bun.spawnSync
  spyOn(Bun, 'spawnSync').mockImplementation(((args: string[], options?: object) => {
    if (args[0] !== 'docker') return originalSpawnSync(args, options as never)
    dockerCalls.push(args)
    return {
      exitCode: 1,
      stdout: Buffer.from(''),
      stderr: Buffer.from('daemon unavailable'),
      success: false,
      exitedDueToTimeout: false,
    } as ReturnType<typeof Bun.spawnSync>
  }) as typeof Bun.spawnSync)

  await expect(
    detach(
      'review-lens',
      'MCP stack preflight fixture',
      {
        cwd: import.meta.dir,
        repo: 'detached-mcp-stack-fixture',
        mcp: true,
        lens: 'correctness',
      },
      'codex',
    ),
  ).rejects.toThrow('daemon unavailable')
  expect(dockerCalls).toEqual([
    ['docker', 'compose', 'ps', '--status', 'running', '--services', 'db'],
  ])
})

test('a detached worker starts in its recorded directory, or the fallback when that is gone', () => {
  expect(spawnCwd('/unregistered', null, false, true, '/fallback')).toBe('/unregistered')
  expect(spawnCwd('/unregistered', null, false, false, '/fallback')).toBe('/fallback')
})

test('detached dispatch refuses an unlinked non-probe before reserving a row', async () => {
  process.env.BOTTEGA_DEPTH = '0'
  await expect(
    detach('summarize', 'unlinked detached fixture', { cwd: '/unregistered' }),
  ).rejects.toThrow(RUN_REFERENCE_REFUSAL)
  expect(
    db().query("SELECT 1 FROM run WHERE prompt_head='unlinked detached fixture'").get(),
  ).toBeNull()
})

test('a findings dispatch carries its resolved round role to the coordinator', async () => {
  process.env.BOTTEGA_DEPTH = '0'
  const cursorRecordId = newRecordId()
  let coordinatorSpec: { reviewRole?: string } | undefined
  const spawnCoordinator = ((_executable: string, args: string[]) => {
    coordinatorSpec = JSON.parse(args.at(-1)!)
    const child = new EventEmitter() as EventEmitter & { pid: number; unref(): void }
    child.pid = process.pid
    child.unref = () => {}
    queueMicrotask(() => child.emit('spawn'))
    return child
  }) as never

  const runId = await detach(
    'review-lens',
    'resolved review role fixture',
    {
      cwd: import.meta.dir,
      lens: 'correctness',
      binding: { cursorRecordId, stepSlug: 'review' },
      resolvedReviewTarget: {
        branch: 'DEV-2403-round-role-fixture',
        commit: 'a'.repeat(40),
        base: 'b'.repeat(40),
      },
    },
    'codex',
    spawnCoordinator,
  )

  expect(coordinatorSpec?.reviewRole).toBe('round')
  expect(db().query('SELECT review_role FROM run WHERE record_id=?').get(runId)).toEqual({
    review_role: 'round',
  })
  expect(
    db().query('SELECT cursor_record_id,step_slug FROM run WHERE record_id=?').get(runId),
  ).toEqual({ cursor_record_id: cursorRecordId, step_slug: 'review' })
})

test('a detached review placeholder records its lens and resolved review branch', async () => {
  process.env.BOTTEGA_DEPTH = '0'
  const branch = 'DEV-2403-placeholder-fixture'
  const spawnCoordinator = (() => {
    const child = new EventEmitter() as EventEmitter & { pid: number; unref(): void }
    child.pid = process.pid
    child.unref = () => {}
    queueMicrotask(() => child.emit('spawn'))
    return child
  }) as never

  const runId = await detach(
    'review-lens',
    'credited detached review fixture',
    {
      cwd: import.meta.dir,
      repo: 'dispatch-repo-fixture',
      key: 'DEV-2403',
      lens: 'correctness',
      resolvedReviewTarget: { branch, commit: 'a'.repeat(40), base: 'b'.repeat(40) },
    },
    'codex',
    spawnCoordinator,
  )

  expect(db().query('SELECT lens,branch FROM run WHERE record_id=?').get(runId)).toEqual({
    lens: 'correctness',
    branch,
  })
  db().query("UPDATE run SET status='stopped' WHERE record_id=?").run(runId)
})

test('a harness continuation placeholder carries its executor and current cursor binding before claim', async () => {
  process.env.BOTTEGA_DEPTH = '0'
  const root = addRun({ agent: 'harness', job: 'review-lens', status: 'asking' })
  const cursorRecordId = newRecordId()
  const explicitCursorRecordId = newRecordId()
  db()
    .query('UPDATE run SET cursor_record_id=?,step_slug=? WHERE record_id=?')
    .run(cursorRecordId, 'review', root)
  writeDispatchState(root, { deliverables: [], timeoutMinutes: 17 })
  let placeholder: unknown
  const spawnCoordinator = (() => {
    placeholder = db()
      .query(
        `SELECT executor,evidence_excluded,harness_wall_bound_ms,cursor_record_id,step_slug FROM run
          WHERE parent_run_record_id=? ORDER BY number DESC LIMIT 1`,
      )
      .get(root)
    const child = new EventEmitter() as EventEmitter & { pid: number; unref(): void }
    child.pid = process.pid
    child.unref = () => {}
    queueMicrotask(() => child.emit('spawn'))
    return child
  }) as never

  await detach(
    'review-lens',
    'harness continuation placeholder fixture',
    {
      cwd: import.meta.dir,
      lens: 'correctness',
      binding: { cursorRecordId: explicitCursorRecordId, stepSlug: 'different-step' },
      resume: {
        kind: 'continue',
        parent: root,
        agent: 'harness',
        turn: 2,
        sessionId: null,
        worktree: null,
      },
    },
    undefined,
    spawnCoordinator,
  )

  expect(placeholder).toEqual({
    executor: 'harness',
    evidence_excluded: null,
    harness_wall_bound_ms: 17 * 60_000,
    cursor_record_id: explicitCursorRecordId,
    step_slug: 'different-step',
  })
})

test('disposable-tree mutation: a registered project coordinator starts in the main checkout', () => {
  expect(spawnCwd('/repo/.claude/worktrees/live', '/repo', true, true, '/fallback')).toBe('/repo')
})

test('a post-insert launch failure marks the reserved row failed/harness', async () => {
  process.env.BOTTEGA_EXEC_PATH = `${dir}/missing-coordinator`
  process.env.BOTTEGA_DEPTH = '0'

  await expect(detach('summarize', 'detach handoff fixture', { cwd: dir })).rejects.toThrow()

  expect(
    db()
      .query(
        `SELECT record_id, status, failure_kind, error FROM run
         WHERE prompt_head='detach handoff fixture' ORDER BY number DESC LIMIT 1`,
      )
      .get(),
  ).toEqual({
    record_id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-7/i),
    status: 'failed',
    failure_kind: 'harness',
    error: expect.stringContaining('detach handoff failed during await coordinator spawn'),
  })
})

test('a migration drain refuses dispatch before reserving a run', async () => {
  const before = (db().query('SELECT count(*) count FROM run').get() as { count: number }).count
  const refusalsBefore = db()
    .query<{ count: number }, []>(
      "SELECT count(*) count FROM contention WHERE resource_kind='store' AND resource_key='migration-drain' AND event_kind='refusal'",
    )
    .get()!.count
  setMigrationDrain(db(), '0155_rebuild', 'draining', { pid: process.pid, startTime: null })
  try {
    await expect(detach('summarize', 'migration drain fixture', { cwd: dir })).rejects.toThrow(
      /refusing dispatch while draining for migration 0155_rebuild .*holder pid .*re-dispatch after .* machine update finishes/,
    )
    const after = (db().query('SELECT count(*) count FROM run').get() as { count: number }).count
    expect(after).toBe(before)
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
})

test('a migrating marker that wins before the detached claim refuses without a run row', async () => {
  const prompt = 'migration drain claim race fixture'
  const refusalsBefore = db()
    .query<{ count: number }, []>(
      "SELECT count(*) count FROM contention WHERE resource_kind='store' AND resource_key='migration-drain' AND event_kind='refusal'",
    )
    .get()!.count
  try {
    await expect(
      detach('summarize', prompt, { cwd: dir }, undefined, undefined, () => {
        setMigrationDrain(db(), '0155_rebuild', 'migrating', {
          pid: process.pid,
          startTime: null,
        })
      }),
    ).rejects.toThrow(/refusing dispatch while migrating for migration 0155_rebuild/)
    expect(db().query('SELECT record_id FROM run WHERE prompt_head=?').get(prompt)).toBeNull()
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
})

test.each([
  ['registered project', '/unregistered', { key: 'DEV-3086' }, 'project add'],
  ['hosted record destination', dir, { key: 'DEV-3086' }, 'project set'],
  [
    'hosted record destination',
    dir,
    { key: 'DEV-3086', space: 'other' },
    'record space invitations',
  ],
  ['task key', dir, { key: undefined, space: 'space-a' }, '--key <KEY>'],
  [
    'command-template',
    dir,
    { key: 'DEV-3086', space: 'space-a', create: 'true' },
    'use a tracked recipe',
  ],
] as const)(
  'a writing probe refuses missing %s before detaching',
  async (missing, cwd, facts, remedy) => {
    const prompt = `refused writing probe ${remedy}`
    const callerCwd = gitRepository('cli-writing-probe')
    temporary.push(callerCwd)
    if (cwd === dir) {
      upsertProject({ recordId: newRecordId(), name: 'dispatch-fixture', path: callerCwd })
    }
    if ('space' in facts) {
      db()
        .query('UPDATE project SET settings=? WHERE name=?')
        .run(
          JSON.stringify({
            space: facts.space,
            worktree: 'create' in facts ? { create: facts.create } : undefined,
          }),
          'dispatch-fixture',
        )
      installRecordApiClient(
        createMemoryRecordApiClient({
          taskFlowStages: [],
          taskFlowProjectSpaces: { fixture: 'space-a' },
        }),
      )
    }
    const count = db().query('SELECT count(*) AS total FROM run').get()
    const files = existsSync(RUNS_DIR) ? readdirSync(RUNS_DIR) : null
    try {
      await expect(
        detach('implement', prompt, {
          cwd: callerCwd,
          repo: cwd === dir ? 'dispatch-fixture' : undefined,
          key: facts.key,
          probe: true,
        }),
      ).rejects.toThrow(new RegExp(`${missing}.*tree\\.legacy-path-retired.*${remedy}`))
      expect(db().query('SELECT count(*) AS total FROM run').get()).toEqual(count)
      expect(existsSync(RUNS_DIR) ? readdirSync(RUNS_DIR) : null).toEqual(files)
    } finally {
      installRecordApiClient(null)
    }
  },
)

test('a read-only probe starts without a project, hosted record or key', async () => {
  const directory = gitRepository('dispatch-reader')
  temporary.push(directory)
  const spawnCoordinator = (() => {
    const child = new EventEmitter() as EventEmitter & { pid: number; unref(): void }
    child.pid = process.pid
    child.unref = () => {}
    queueMicrotask(() => child.emit('spawn'))
    return child
  }) as never
  const id = await detach(
    'understand',
    'unregistered reader fixture',
    {
      cwd: directory,
      probe: true,
    },
    'codex',
    spawnCoordinator,
  )
  expect(
    db().query('SELECT project_record_id, launch_key FROM run WHERE record_id=?').get(id),
  ).toEqual({ project_record_id: null, launch_key: null })
})

test('a direct writing run refuses before making prompt artifacts', async () => {
  const cwd = gitRepository('direct-writing-admission')
  temporary.push(cwd)
  const count = db().query('SELECT count(*) AS total FROM run').get()
  const files = existsSync(RUNS_DIR) ? readdirSync(RUNS_DIR) : null
  await expect(
    run({
      job: 'implement',
      prompt: 'direct writing test',
      cwd,
      key: 'DEV-3086',
      probe: true,
    }),
  ).rejects.toThrow(/registered project.*tree\.legacy-path-retired.*project add/)
  expect(db().query('SELECT count(*) AS total FROM run').get()).toEqual(count)
  expect(existsSync(RUNS_DIR) ? readdirSync(RUNS_DIR) : null).toEqual(files)
})

test.each(['run start --key', 'run start --change', 'run()', 'detach'] as const)(
  '%s refuses a named project for an unrelated checkout before writing',
  async (entry) => {
    const cwd = gitRepository('unregistered-writing-checkout')
    const registered = gitRepository('registered-writing-checkout')
    temporary.push(cwd, registered)
    const repo = 'registered-writing-checkout'
    const key = 'DEV-3086'
    const prompt = 'unregistered checkout with an explicit repo'
    upsertProject({
      recordId: newRecordId(),
      name: repo,
      path: registered,
      settings: { trunk: 'main', space: 'space-a' },
    })
    installRecordApiClient(
      createMemoryRecordApiClient({
        taskFlowStages: [],
        taskFlowProjectSpaces: { [repo]: 'space-a' },
      }),
    )
    const rows = db().query('SELECT count(*) AS total FROM run').get()
    const files = existsSync(RUNS_DIR) ? readdirSync(RUNS_DIR) : null
    try {
      const task = entry === 'run start --change' ? ['--change', newRecordId()] : ['--key', key]
      const launch =
        entry === 'run()'
          ? run({ job: 'implement', cwd, repo, key, prompt, probe: true })
          : entry === 'detach'
            ? detach('implement', prompt, { cwd, repo, key, probe: true })
            : doCommand(
                ['do', 'implement', '--repo', repo, '--cwd', cwd, ...task, '--probe', prompt],
                { cwd: () => cwd, error: () => {}, printRunId: () => {} },
              )
      await expect(launch).rejects.toThrow(
        /registered project.*tree\.legacy-path-retired.*project add/,
      )
      expect(db().query('SELECT count(*) AS total FROM run').get()).toEqual(rows)
      expect(existsSync(RUNS_DIR) ? readdirSync(RUNS_DIR) : null).toEqual(files)
    } finally {
      installRecordApiClient(null)
    }
  },
)
