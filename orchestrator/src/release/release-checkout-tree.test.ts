import { afterEach, beforeEach, expect, test } from 'bun:test'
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
import { releaseChangeTreeByPath } from '../close/change-tree-release.ts'
import { closeOutRun } from '../close/close-out.ts'
import { db } from '../database/db.ts'
import { runLeaseState } from '../run/run-lease.ts'
import { RELEASE_TREE_JOB } from '../run/synthetic-lifecycle-job.ts'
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
      worktree: { allocate: { ports: ['web'] } },
    }),
  )
  git(repo, 'add', '.')
  git(repo, 'commit', '-m', 'add release recipe')
  base = git(repo, 'rev-parse', 'HEAD')
  git(repo, 'remote', 'add', 'origin', repo)
  git(repo, 'update-ref', 'refs/remotes/origin/master', base)
})

afterEach(() => removeGitRepository(repo))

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
      .query('SELECT status, error, launch_key, branch FROM run WHERE record_id=?')
      .get(run.record_id),
  ).toEqual({ status: failure ? 'failed' : 'ok', error: failure, launch_key: null, branch: null })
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
  expect(adoptReleaseCheckout(id, false)).toBeNull()
  await expect(
    closeOutRun(id, { intent: 'sweep', releaseChangeTree: releaseChangeTreeByPath }),
  ).resolves.toMatchObject({ outcome: 'released' })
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
    expect(adoptReleaseCheckout(id, false)).toContain(
      scenario === 'different-path' ? 'does not register' : 'expected Git lock reason',
    )
    expect(existsSync(join(actualPath, '.orch-run'))).toBeFalse()
    expect(git(repo, 'worktree', 'list', '--porcelain')).toBe(before)
  },
)
