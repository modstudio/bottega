import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  addProject,
  git,
  gitRepository,
  removeGitRepository,
} from '../../test/fixtures/offline-branch-landing.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { sweepRuns } from '../cleanup/cleanup-sweep.ts'
import { db } from '../database/db.ts'
import { recipeSchema } from '../recipe/recipe-schema.ts'
import { claimDatabaseName, recordCreatedWorktreeClaims } from '../resources/resource-claims.ts'
import { runLeaseState } from '../run/run-lease.ts'
import { RELEASE_TREE_JOB } from '../run/synthetic-lifecycle-job.ts'
import { attributeWorktree } from '../worktree/worktree-create.ts'
import { adoptReleaseCheckout, createReleaseCheckout } from './release-checkout-tree.ts'

let repo: string
let base: string
let projectId: string

beforeEach(() => {
  repo = gitRepository('release')
  projectId = addProject('release-fixture', repo)
  writeFileSync(
    join(repo, `${PLATFORM_SLUG}.jsonc`),
    JSON.stringify({
      worktree: { allocate: { ports: ['web'] }, create: [] },
    }),
  )
  writeFileSync(join(repo, '.gitignore'), 'app.sqlite\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-m', 'add release recipe')
  base = git(repo, 'rev-parse', 'HEAD')
  git(repo, 'remote', 'add', 'origin', repo)
  git(repo, 'update-ref', 'refs/remotes/origin/master', base)
})

afterEach(() => removeGitRepository(repo))

async function sweepReleaseFixture(dryRun = false) {
  const actualSpawnSync = Bun.spawnSync.bind(Bun)
  const docker = spyOn(Bun, 'spawnSync').mockImplementation(((argv: string[], options) => {
    if (argv[0] === 'docker' && ['ps', 'volume', 'network', 'images'].includes(argv[1] ?? ''))
      return { exitCode: 0, success: true, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }
    return actualSpawnSync(argv, options)
  }) as typeof Bun.spawnSync)
  const lines: string[] = []
  try {
    await sweepRuns(
      {
        project: 'release-fixture',
        dryRun,
        force: false,
        presentation: {
          log: (...values) => lines.push(values.join(' ')),
          error: (...values) => lines.push(values.join(' ')),
          setExitCode: () => {},
          keptBranchLine: () => '',
        },
      },
      {
        observeGrokTrustHeadings: () => ({ succeeded: true, headings: [] }),
        grokTrustPathFromHeading: () => null,
        hubTaskReader: async () => [],
      },
    )
  } finally {
    docker.mockRestore()
  }
  return lines
}

test.each([null, 'deployment failed'])('a detached release closes with %p', async (failure) => {
  const refs = git(repo, 'for-each-ref', 'refs/heads')
  const checkout = await createReleaseCheckout(repo, 'release-fixture', base)
  const run = db()
    .query<{ record_id: string; status: string }, [string]>(
      'SELECT record_id,status FROM run WHERE worktree=?',
    )
    .get(checkout.path)!
  try {
    expect(run.status).toBe('running')
    expect(runLeaseState(run.record_id)).toBe('held')
    if (failure === null) {
      await sweepReleaseFixture()
      expect(existsSync(checkout.path)).toBeTrue()
      expect(db().query('SELECT status FROM run WHERE record_id=?').get(run.record_id)).toEqual({
        status: 'running',
      })
    }
    expect(git(checkout.path, 'rev-parse', 'HEAD')).toBe(base)
    expect(git(checkout.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD')
    expect(git(checkout.path, 'remote', 'get-url', 'origin')).toBe(repo)
    expect(() =>
      git(checkout.path, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'),
    ).toThrow()
    expect(git(checkout.path, 'rev-parse', 'origin/master')).toBe(base)
    expect(
      db()
        .query(
          "SELECT 1 FROM resource_claim WHERE run_record_id=? AND kind='port' AND state='claimed'",
        )
        .get(run.record_id),
    ).not.toBeNull()
  } finally {
    await expect(checkout.finish(failure)).resolves.toMatchObject({ outcome: 'released' })
  }
  expect(existsSync(checkout.path)).toBeFalse()
  expect(git(repo, 'for-each-ref', 'refs/heads')).toBe(refs)
  expect(
    db()
      .query('SELECT status, error, launch_key, branch, latency_ms FROM run WHERE record_id=?')
      .get(run.record_id),
  ).toEqual({
    status: failure ? 'failed' : 'ok',
    error: failure,
    launch_key: null,
    branch: null,
    latency_ms: expect.any(Number),
  })
  expect(
    db()
      .query("SELECT 1 FROM resource_claim WHERE run_record_id=? AND state='claimed'")
      .get(run.record_id),
  ).toBeNull()
})

function interruptedRelease(): { id: string; path: string } {
  const id = addRun({ agent: '(release)', job: RELEASE_TREE_JOB, status: 'stale' })
  const path = join(repo, '.claude', 'worktrees', `orch-${id}`)
  db()
    .query(
      "UPDATE run SET cwd=?,worktree=?,project_record_id=?,repo=?,base_commit=?,worktree_source='recipe' WHERE record_id=?",
    )
    .run(repo, path, projectId, 'release-fixture', base, id)
  recordCreatedWorktreeClaims(db(), {
    rootRunId: id,
    runId: id,
    projectId,
    owned: true,
    path,
    head: base,
    mintedBranch: null,
    label: id,
    claimedAt: new Date().toISOString(),
  })
  mkdirSync(dirname(path), { recursive: true })
  return { id, path }
}

test('release recovery adopts the creation lock and leaves ordinary close-out to remove the checkout', async () => {
  const { id, path } = interruptedRelease()
  git(
    repo,
    'worktree',
    'add',
    '--detach',
    '--lock',
    '--reason',
    `${PLATFORM_SLUG} release ${id}`,
    path,
    base,
  )
  const registration = git(repo, 'worktree', 'list', '--porcelain')
  const preview = await sweepReleaseFixture(true)
  expect(preview.join('\n')).toContain(`would reclaim ${id}`)
  expect(existsSync(path)).toBeTrue()
  expect(existsSync(join(path, '.orch-run'))).toBeFalse()
  expect(git(repo, 'worktree', 'list', '--porcelain')).toBe(registration)

  const lines = await sweepReleaseFixture()
  expect(lines.join('\n')).toContain(`reclaimed ${id}`)
  expect(existsSync(path)).toBeFalse()
})

test.each(['wrong-owner', 'missing-lock', 'different-path'])(
  'release recovery refuses %s',
  (scenario) => {
    const { id, path } = interruptedRelease()
    const actualPath = scenario === 'different-path' ? `${path}-other` : path
    const reason = scenario === 'wrong-owner' ? 'another release' : `${PLATFORM_SLUG} release ${id}`
    const lock = scenario === 'missing-lock' ? [] : ['--lock', '--reason', reason]
    git(repo, 'worktree', 'add', '--detach', ...lock, actualPath, base)
    if (scenario === 'different-path') mkdirSync(path)
    const before = git(repo, 'worktree', 'list', '--porcelain')
    expect(adoptReleaseCheckout(id, false)).toEqual({
      kind: 'held',
      reason: expect.stringContaining(
        scenario === 'different-path' ? 'does not register' : 'expected Git lock reason',
      ),
    })
    expect(existsSync(join(actualPath, '.orch-run'))).toBeFalse()
    expect(git(repo, 'worktree', 'list', '--porcelain')).toBe(before)
  },
)

test('sweep settles a release interrupted before Git adds the checkout', async () => {
  const { id, path } = interruptedRelease()
  expect((await sweepReleaseFixture()).join('\n')).toContain(`already absent ${id}`)
  expect(db().query('SELECT state FROM resource_claim WHERE allocation_key=?').get(path)).toEqual({
    state: 'absent',
  })
})

test('failed release setup undoes completed steps and closes the checkout', async () => {
  writeFileSync(
    join(repo, `${PLATFORM_SLUG}.jsonc`),
    JSON.stringify({
      worktree: {
        create: [
          {
            name: 'create stamp',
            run: { command: 'touch', args: ['{main}/setup-stamp'] },
            undo: { command: 'rm', args: ['-f', '{main}/setup-stamp'] },
          },
          {
            name: 'fail setup',
            run: { command: 'false', args: [] },
            undo: { command: 'true', args: [] },
          },
        ],
      },
    }),
  )
  git(repo, 'add', '.')
  git(repo, 'commit', '-m', 'add a failing setup step')
  await expect(
    createReleaseCheckout(repo, 'setup failure', git(repo, 'rev-parse', 'HEAD')),
  ).rejects.toThrow('fail setup')
  expect(existsSync(join(repo, 'setup-stamp'))).toBeFalse()
  expect(db().query('SELECT status,worktree FROM run WHERE job=?').get(RELEASE_TREE_JOB)).toEqual({
    status: 'failed',
    worktree: null,
  })
})

test.each([
  { present: true, owned: true },
  { present: false, owned: true },
  { present: true, owned: false },
])('sweep recovers interrupted provisioning with database %p', async ({ present, owned }) => {
  const { id, path } = interruptedRelease()
  git(repo, 'worktree', 'add', '--detach', path, base)
  attributeWorktree({ path, branch: '', base, repoRoot: repo, source: 'recipe' }, id)
  const recipe = recipeSchema.parse({
    allocate: {
      databases: {
        app: {
          engine: 'sqlite',
          name: 'app.sqlite',
          provision: { from: 'base.sqlite', connection: { key: 'UNUSED' } },
        },
      },
    },
    create: [
      {
        name: 'create stamp',
        run: { command: 'touch', args: ['{main}/setup-stamp'] },
        undo: { command: 'rm', args: ['-f', '{main}/setup-stamp'] },
      },
    ],
  })
  db()
    .query("UPDATE run SET recipe_snapshot=?,resource_teardown='pending' WHERE record_id=?")
    .run(
      JSON.stringify({
        source: { path: `${PLATFORM_SLUG}.jsonc`, commit: base },
        recipe,
        allocations: { index: 1, ports: {}, databases: { app: 'app.sqlite' }, strings: {} },
        databaseOwnership: owned ? { app: true } : {},
      }),
      id,
    )
  claimDatabaseName(db(), {
    rootRunId: id,
    runId: id,
    projectId,
    name: 'app',
    engine: 'sqlite',
    value: 'app.sqlite',
    claimedAt: new Date().toISOString(),
    templateHasIndex: false,
  })
  if (present) {
    writeFileSync(join(path, 'app.sqlite'), 'fixture')
    writeFileSync(join(repo, 'setup-stamp'), 'create step interrupted')
  }
  const lines = await sweepReleaseFixture()
  if (!owned) {
    expect(lines.join('\n')).toContain('database app.sqlite has no recorded ownership')
    expect(existsSync(join(path, 'app.sqlite'))).toBeTrue()
    expect(
      db()
        .query("SELECT state FROM resource_claim WHERE run_record_id=? AND kind='database'")
        .get(id),
    ).toEqual({ state: 'claimed' })
    return
  }
  expect(lines.join('\n')).toContain(`reclaimed ${id}`)
  expect(existsSync(path)).toBeFalse()
  expect(existsSync(join(repo, 'setup-stamp'))).toBeFalse()
  expect(
    db().query("SELECT 1 FROM resource_claim WHERE run_record_id=? AND state='claimed'").get(id),
  ).toBeNull()
})

test('provisioning saves database ownership before issuing the create command', async () => {
  writeFileSync(
    join(repo, `${PLATFORM_SLUG}.jsonc`),
    JSON.stringify({
      worktree: {
        allocate: {
          databases: {
            app: {
              engine: 'postgres',
              name: 'release_app',
              provision: { from: 'base', connection: { key: 'DATABASE_URL' } },
            },
          },
        },
        create: [],
      },
    }),
  )
  git(repo, 'add', '.')
  git(repo, 'commit', '-m', 'declare release database')
  writeFileSync(join(repo, '.env'), 'DATABASE_URL=postgres://fixture@db.invalid/base\n')

  const actualSpawnSync = Bun.spawnSync.bind(Bun)
  let snapshotAtCreate: unknown
  const spawn = spyOn(Bun, 'spawnSync').mockImplementation(((argv: string[], options) => {
    if (argv[0] !== 'psql') return actualSpawnSync(argv, options)
    if (argv.some((arg) => arg.startsWith('CREATE DATABASE'))) {
      const row = db()
        .query<{ recipe_snapshot: string }, [string]>('SELECT recipe_snapshot FROM run WHERE job=?')
        .get(RELEASE_TREE_JOB)!
      snapshotAtCreate = JSON.parse(row.recipe_snapshot)
    }
    return { exitCode: 0, success: true, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }
  }) as typeof Bun.spawnSync)
  try {
    const checkout = await createReleaseCheckout(
      repo,
      'release-fixture',
      git(repo, 'rev-parse', 'HEAD'),
    )
    await expect(checkout.finish(null)).resolves.toMatchObject({ outcome: 'released' })
    expect(snapshotAtCreate).toMatchObject({
      allocations: { databases: { app: 'release_app' } },
      databaseOwnership: { app: true },
    })
  } finally {
    spawn.mockRestore()
  }
})
