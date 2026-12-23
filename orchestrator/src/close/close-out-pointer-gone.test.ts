import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { newRecordId } from '../../../shared/record-id.ts'
import { addRun, dir } from '../../test/fixtures/store.ts'
import { readerCloneArchiveDirectory } from '../cleanup/reader-clone-archive-retention.ts'
import { db } from '../database/db.ts'
import { git } from '../git/git-environment.ts'
import { upsertProject } from '../project/projects.ts'
import { unmatchedChangeTreeRelease } from './close-out.fixture.ts'
import { closeOutRun } from './close-out.ts'
import { gonePointerPlan } from './gone-pointer-tree.ts'

/** A run whose recorded tree is a plain directory: its git pointer is gone and no checkout names it. */
function gonePointerFixture() {
  const id = addRun({ agent: 'codex', job: 'implement', status: 'ok' })
  const project = `gone-pointer-${id}`
  const fixtureRoot = realpathSync(dir)
  const repo = join(fixtureRoot, project)
  mkdirSync(repo, { recursive: true })
  git(['init', '--initial-branch=main'], repo)
  writeFileSync(join(repo, 'tracked.txt'), 'committed\n')
  git(['add', '-A'], repo)
  git(
    ['-c', 'user.name=Orch Test', '-c', 'user.email=orch@example.invalid', 'commit', '-m', 'init'],
    repo,
  )
  const base = git(['rev-parse', 'HEAD'], repo)
  const branch = `DEV-1-orch-${id}`
  git(['branch', branch], repo)
  const tree = join(repo, '.claude', 'worktrees', `orch-${id}`)
  mkdirSync(tree, { recursive: true })
  writeFileSync(join(tree, 'tracked.txt'), 'committed\n')
  writeFileSync(join(tree, '.orch-run'), `${id}\n${repo}\nsource: git\n`)
  const projectRecordId = newRecordId()
  upsertProject({
    recordId: projectRecordId,
    name: project,
    path: repo,
    settings: { trunk: 'main' },
  })
  db()
    .query(
      `UPDATE run SET repo=?, project_record_id=?, cwd=?, worktree=?, branch=?, minted_branch=?,
       base_commit=?, worktree_source='git', head_commit=?, launch_key='DEV-1' WHERE record_id=?`,
    )
    .run(project, projectRecordId, tree, tree, branch, branch, base, base, id)
  return {
    id,
    project,
    repo,
    tree,
    cleanup: () => {
      rmSync(repo, { recursive: true, force: true })
      rmSync(dirname(readerCloneArchiveDirectory()), { recursive: true, force: true })
    },
  }
}

const close = (id: string) =>
  closeOutRun(id, { intent: 'terminal', releaseChangeTree: unmatchedChangeTreeRelease })

describe('close-out of a tree whose git pointer is gone', () => {
  test('archives a tree with no uncommitted files, then reclaims it', async () => {
    const fixture = gonePointerFixture()
    try {
      const result = await close(fixture.id)

      expect(['released', 'absent']).toContain(result.outcome)
      expect(existsSync(fixture.tree)).toBe(false)
      const archived = join(readerCloneArchiveDirectory(), fixture.project)
      expect(readdirSync(archived).some((name) => name.startsWith(`orch-${fixture.id}-`))).toBe(
        true,
      )
      expect((await close(fixture.id)).outcome).toBe('absent')
    } finally {
      fixture.cleanup()
    }
  })

  test('holds a tree with an uncommitted file and names the file count and the clearing action', async () => {
    const fixture = gonePointerFixture()
    writeFileSync(join(fixture.tree, 'scratch.txt'), 'uncommitted\n')
    try {
      const result = await close(fixture.id)

      expect(result.outcome).toBe('held')
      expect(result.detail).toContain('1 uncommitted file')
      expect(result.detail).toContain('commit or archive the files the tree still holds')
      expect(result.detail).not.toContain('could not be established')
      expect(existsSync(fixture.tree)).toBe(true)
    } finally {
      fixture.cleanup()
    }
  })

  test('holds a tree whose archive destination is unwritable and names the archive path', async () => {
    const fixture = gonePointerFixture()
    const archiveProject = join(readerCloneArchiveDirectory(), fixture.project)
    mkdirSync(readerCloneArchiveDirectory(), { recursive: true })
    writeFileSync(archiveProject, 'not a directory')
    try {
      const result = await close(fixture.id)

      expect(result.outcome).toBe('held')
      expect(result.detail).toContain(archiveProject)
      expect(existsSync(fixture.tree)).toBe(true)
    } finally {
      fixture.cleanup()
    }
  })

  test('archives a tree equal to its run tip after trunk moved past it, counting no files', async () => {
    const fixture = gonePointerFixture()
    writeFileSync(join(fixture.repo, 'trunk-only.txt'), 'trunk moved\n')
    git(['add', '-A'], fixture.repo)
    git(
      [
        '-c',
        'user.name=Orch Test',
        '-c',
        'user.email=orch@example.invalid',
        'commit',
        '-m',
        'trunk',
      ],
      fixture.repo,
    )
    try {
      const result = await close(fixture.id)

      expect(['released', 'absent']).toContain(result.outcome)
      expect(existsSync(fixture.tree)).toBe(false)
    } finally {
      fixture.cleanup()
    }
  })

  test('a dry run forecasts the archive and moves nothing', async () => {
    const fixture = gonePointerFixture()
    try {
      const result = await closeOutRun(fixture.id, {
        intent: 'terminal',
        dryRun: true,
        releaseChangeTree: unmatchedChangeTreeRelease,
      })

      expect(result.detail).toContain('would archive')
      expect(result.detail).toContain('then reclaim it')
      expect(existsSync(fixture.tree)).toBe(true)
    } finally {
      fixture.cleanup()
    }
  })

  test('a live run on the tree holds it and nothing is archived', async () => {
    const fixture = gonePointerFixture()
    const live = addRun({ agent: 'codex', job: 'implement', status: 'running' })
    db()
      .query('UPDATE run SET worktree=?, cwd=? WHERE record_id=?')
      .run(fixture.tree, fixture.tree, live)
    try {
      const result = await close(fixture.id)

      expect(result.outcome).not.toBe('released')
      expect(existsSync(fixture.tree)).toBe(true)
      expect(existsSync(readerCloneArchiveDirectory())).toBe(false)
    } finally {
      fixture.cleanup()
    }
  })

  test('a process working inside the tree holds it and nothing is archived', async () => {
    const fixture = gonePointerFixture()
    const holder = Bun.spawn(['sleep', '30'], { cwd: fixture.tree })
    try {
      const result = await close(fixture.id)

      expect(result.outcome).toBe('held')
      expect(existsSync(fixture.tree)).toBe(true)
      expect(existsSync(readerCloneArchiveDirectory())).toBe(false)
    } finally {
      holder.kill()
      fixture.cleanup()
    }
  })
})

describe('a gone-pointer verdict reads the worktree listing', () => {
  test('a repo root that is not a repository holds with an unreadable listing, never gone', () => {
    const root = join(realpathSync(dir), `not-a-repo-${newRecordId()}`)
    const runId = newRecordId()
    const tree = join(root, 'tree')
    mkdirSync(tree, { recursive: true })
    writeFileSync(join(tree, '.orch-run'), `${runId}\n${root}\nsource: git\n`)
    try {
      const plan = gonePointerPlan(
        {
          runId,
          treePath: tree,
          repoRoot: root,
          project: null,
          branch: null,
          baseCommit: null,
          conversationIds: [runId],
          sharerRunIds: [],
        },
        false,
      )
      expect(plan.kind).toBe('result')
      if (plan.kind !== 'result') return
      expect(plan.result).toMatchObject({ outcome: 'held' })
      expect(plan.result.detail).toContain(`the worktree listing of ${root}`)
      expect(existsSync(tree)).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
