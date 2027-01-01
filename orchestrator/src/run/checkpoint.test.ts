import { Database } from 'bun:sqlite'
import { afterAll, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { newRecordId } from '../../../shared/record-id.ts'
import { applyMigrations } from '../database/migrations.ts'
import { fixtureProjectRecordId } from '../database/test-database.fixture.ts'
import { git } from '../git/git-environment.ts'
import { writingRunTempDir } from '../run-owned-paths.ts'
import { checkpointRun, latestCheckpoint, recordFailedIdlePreservation } from './checkpoint.ts'

const temporary = mkdtempSync(join(tmpdir(), 'orch-checkpoint-'))
const branch = 'DEV-835-checkpoint-test'
const hostContainment = { gitDir: null, hooksDir: null, disableHooks: false } as const
const identity = {
  GIT_AUTHOR_NAME: 'Orch Test',
  GIT_AUTHOR_EMAIL: 'orch@example.invalid',
  GIT_COMMITTER_NAME: 'Orch Test',
  GIT_COMMITTER_EMAIL: 'orch@example.invalid',
}

afterAll(() => rmSync(temporary, { recursive: true, force: true }))

function fixture(name: string): { database: Database; repository: string; runId: string } {
  const repository = join(temporary, name)
  mkdirSync(repository)
  git(['init', '-b', branch], repository)
  writeFileSync(join(repository, 'tracked.ts'), 'export const tracked = true\n')
  git(['add', 'tracked.ts'], repository)
  git(
    [
      '-c',
      'user.name=Orch Test',
      '-c',
      'user.email=orch@example.invalid',
      'commit',
      '-m',
      'initial',
    ],
    repository,
  )
  const database = new Database(':memory:')
  applyMigrations(database)
  fixtureProjectRecordId(database)
  const runId = newRecordId()
  database
    .query(
      `INSERT INTO run (number,record_id,started_at,agent,job,prompt_sha,prompt_bytes,prompt_head,status,project_record_id)
       VALUES (835,?,'2026-10-15','codex','implement','sha',1,'checkpoint','running',
               (SELECT record_id FROM project ORDER BY name LIMIT 1))`,
    )
    .run(runId)
  return { database, repository, runId }
}

function checkpoint(database: Database, repository: string, runId: string) {
  return checkpointRun({
    database,
    runId,
    worktree: repository,
    branch,
    taskKey: 'DEV-835',
    scratchDir: temporary,
    guardEnvironment: identity,
    containment: hostContainment,
  })
}

test('checkpoint leaves a clean tree without a commit', () => {
  const { database, repository, runId } = fixture('clean')
  try {
    const head = git(['rev-parse', 'HEAD'], repository)

    expect(checkpoint(database, repository, runId).created).toBe(false)
    expect(git(['rev-parse', 'HEAD'], repository)).toBe(head)
  } finally {
    database.close()
  }
})

test('checkpoint commits tracked work without a task key under the run id', () => {
  const { database, repository, runId } = fixture('keyless-tracked')
  try {
    writeFileSync(join(repository, 'tracked.ts'), 'export const tracked = false\n')

    const result = checkpointRun({
      database,
      runId,
      worktree: repository,
      branch,
      taskKey: null,
      scratchDir: temporary,
      guardEnvironment: identity,
      containment: hostContainment,
    })

    expect(result.created).toBe(true)
    expect(git(['show', '-s', '--format=%s', 'HEAD'], repository)).toBe(
      `checkpoint run ${runId.slice(0, 12)} #1`,
    )
  } finally {
    database.close()
  }
})

test('checkpoint commits a fresh untracked file', () => {
  const { database, repository, runId } = fixture('untracked')
  try {
    writeFileSync(join(repository, 'fresh.ts'), 'export const fresh = true\n')

    expect(checkpoint(database, repository, runId).created).toBe(true)
    expect(git(['show', '--format=', '--name-only', 'HEAD'], repository)).toBe('fresh.ts')
    expect(
      database.query<{ record_id: string }, []>('SELECT record_id FROM run_checkpoint').get()
        ?.record_id,
    ).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
  } finally {
    database.close()
  }
})

// Lifecycle class C5 · bottega#3412 · removed in slice 8 with the legacy path; change-tree teardown removes the writing path before the case below can checkpoint again
test.failing('a checkpointer stops writing once its run is closed out', () => {
  const { database, repository, runId } = fixture('closed-run')
  try {
    database.query("UPDATE run SET status='failed' WHERE record_id=?").run(runId)
    writeFileSync(join(repository, 'tracked.ts'), 'export const tracked = false\n')
    const head = git(['rev-parse', 'HEAD'], repository)

    expect(checkpoint(database, repository, runId).created).toBe(false)
    expect(git(['rev-parse', 'HEAD'], repository)).toBe(head)
  } finally {
    database.close()
  }
})

test('a removed change tree receives no checkpoint', () => {
  const { database, repository, runId } = fixture('released-change-tree')
  try {
    const removedBranch = 'DEV-835-removed-change-tree'
    const removedTree = join(temporary, 'removed-change-tree-worktree')
    git(['branch', removedBranch], repository)
    git(['worktree', 'add', removedTree, removedBranch], repository)
    writeFileSync(join(removedTree, 'tracked.ts'), 'export const tracked = false\n')
    const tip = git(['rev-parse', removedBranch], repository)
    rmSync(removedTree, { recursive: true })

    expect(
      checkpointRun({
        database,
        runId,
        worktree: removedTree,
        branch: removedBranch,
        taskKey: 'DEV-835',
        scratchDir: temporary,
        guardEnvironment: identity,
        containment: hostContainment,
      }).created,
    ).toBe(false)
    expect(git(['rev-parse', removedBranch], repository)).toBe(tip)
    expect(
      database
        .query<{ count: number }, [string]>(
          'SELECT count(*) count FROM run_checkpoint WHERE run_record_id=?',
        )
        .get(runId)?.count,
    ).toBe(0)
  } finally {
    database.close()
  }
})

test('checkpoint does not commit a gitignored file', () => {
  const { database, repository, runId } = fixture('ignored')
  try {
    writeFileSync(join(repository, '.gitignore'), '*.log\n')
    writeFileSync(join(repository, 'ignored.log'), 'not checkpointed\n')

    expect(checkpoint(database, repository, runId).created).toBe(true)
    expect(git(['show', '--format=', '--name-only', 'HEAD'], repository)).toBe('.gitignore')
  } finally {
    database.close()
  }
})

test('latest checkpoint uses creation time and UUID as its deterministic tie-break', () => {
  const { database, runId } = fixture('latest-checkpoint')
  try {
    database.exec(`
      INSERT INTO run_checkpoint(record_id,run_record_id,checkpoint_no,commit_sha,task_pointer,final,created_at)
      VALUES ('01990000-0000-7000-8000-000000000002','${runId}',1,'earlier','earlier',0,'2026-10-24T01:00:00.000Z'),
             ('01990000-0000-7000-8000-000000000001','${runId}',2,'later','later',0,'2026-10-24T02:00:00.000Z');
    `)
    expect(latestCheckpoint(database, runId)).toEqual({
      commit_sha: 'later',
      checkpoint_no: 2,
      task_pointer: 'later',
    })
    // Same millisecond: only the UUID tie-break picks the greater record id.
    database.exec(`
      INSERT INTO run_checkpoint(record_id,run_record_id,checkpoint_no,commit_sha,task_pointer,final,created_at)
      VALUES ('01990000-0000-7000-8000-0000000000b2','${runId}',3,'tie-greater','tie-greater',0,'2026-10-24T03:00:00.000Z'),
             ('01990000-0000-7000-8000-0000000000b1','${runId}',4,'tie-smaller','tie-smaller',0,'2026-10-24T03:00:00.000Z');
    `)
    expect(latestCheckpoint(database, runId)?.commit_sha).toBe('tie-greater')
  } finally {
    database.close()
  }
})

test('a writing ACP checkpoint uses its recorded gitdir and never runs authored hooks', () => {
  const { database, repository, runId } = fixture('acp-hooks')
  try {
    const hooks = join(repository, '.githooks')
    mkdirSync(hooks)
    const hook = join(hooks, 'reference-transaction')
    writeFileSync(hook, '#!/bin/sh\nexit 91\n')
    chmodSync(hook, 0o755)
    git(['config', 'core.hooksPath', '.githooks'], repository)
    writeFileSync(join(repository, 'fresh.ts'), 'export const fresh = true\n')
    mkdirSync(join(temporary, 'checkpoint-hooks'), { recursive: true })

    const result = checkpointRun({
      database,
      runId,
      worktree: repository,
      branch,
      taskKey: 'DEV-835',
      scratchDir: temporary,
      guardEnvironment: identity,
      containment: {
        gitDir: join(repository, '.git'),
        hooksDir: join(temporary, 'checkpoint-hooks'),
        disableHooks: true,
      },
    })

    expect(result.created).toBe(true)
    expect(git(['show', '--format=', '--name-only', 'HEAD'], repository)).toContain('fresh.ts')
  } finally {
    database.close()
  }
})

test('failed idle preservation excludes the run temp when it contains a unix socket', async () => {
  const parent = mkdtempSync(join(temporary, 'preservation-socket-'))
  const scratchDir = join(parent, 'scratch')
  const temporaryDirectory = writingRunTempDir(scratchDir)
  const socketPath = join(temporaryDirectory, 'worker.sock')
  mkdirSync(temporaryDirectory, { recursive: true })
  writeFileSync(join(scratchDir, 'ordinary.txt'), 'preserve me\n')
  const server = createServer()
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(socketPath, resolve)
    })

    const result = recordFailedIdlePreservation({
      runId: newRecordId(),
      scratchDir,
      worktree: null,
      error: 'fixture failure',
    })

    expect(existsSync(result.snapshotDir)).toBe(true)
    expect(readFileSync(join(result.snapshotDir, 'ordinary.txt'), 'utf8')).toBe('preserve me\n')
    expect(existsSync(join(result.snapshotDir, 'tmp'))).toBe(false)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    rmSync(parent, { recursive: true, force: true })
  }
})
