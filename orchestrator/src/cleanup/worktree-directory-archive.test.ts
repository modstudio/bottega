import { expect, test } from 'bun:test'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { dir } from '../../test/fixtures/store.ts'
import { db } from '../database/db.ts'
import { git, worktreeListPorcelainZ } from '../git/git-environment.ts'
import { projectByName, upsertProject } from '../project/projects.ts'
import { observedChangeWorktree, observedChangeWorktrees } from '../worktree/worktree-inventory.ts'
import { prepareFilesystemOrphanCandidate } from './cleanup-sweep-orphan-flow.ts'
import {
  pruneReaderCloneArchives,
  READER_CLONE_ARCHIVE_RETENTION_DAYS,
} from './reader-clone-archive-retention.ts'
import { archiveDirectoryByPath } from './worktree-directory-archive.ts'

const day = 86_400_000

function backdateTree(path: string): void {
  const at = new Date(Date.now() - 8 * day)
  for (const entry of readdirSync(path)) {
    const child = join(path, entry)
    if (lstatSync(child).isDirectory()) backdateTree(child)
    utimesSync(child, at, at)
  }
  utimesSync(path, at, at)
}

function lockedFixture(label: string, lockReason: string | null, folderId = newRecordId()) {
  const projectRecordId = newRecordId()
  const name = `${label}-${projectRecordId}`
  const spelledProjectPath = join(dir, name)
  mkdirSync(spelledProjectPath, { recursive: true })
  const projectPath = realpathSync(spelledProjectPath)
  const root = join(projectPath, '.claude', 'worktrees')
  const path = join(root, `orch-${folderId}`)
  git(['init', '--initial-branch=main'], projectPath)
  writeFileSync(join(projectPath, 'tracked.txt'), 'base\n')
  git(['add', 'tracked.txt'], projectPath)
  git(
    ['-c', 'user.name=Orch Test', '-c', 'user.email=orch@example.invalid', 'commit', '-m', 'base'],
    projectPath,
  )
  mkdirSync(root, { recursive: true })
  git(['worktree', 'add', '-b', `fixture-${folderId}`, path], projectPath)
  const lockArgs =
    lockReason === null
      ? ['worktree', 'lock', path]
      : ['worktree', 'lock', '--reason', lockReason, path]
  git(lockArgs, projectPath)
  backdateTree(path)
  upsertProject({ recordId: projectRecordId, name, path: projectPath, settings: {} })
  return {
    project: projectByName(name)!,
    projectPath,
    root,
    path,
    name: `orch-${folderId}`,
    folderId,
    lockReason,
    runsDirectory: join(projectPath, 'state', 'runs'),
  }
}

async function prepare(
  target: ReturnType<typeof lockedFixture>,
  lookup: () => Promise<boolean>,
  dry = false,
) {
  const lines: string[] = []
  const errors: string[] = []
  const result = await prepareFilesystemOrphanCandidate({
    database: db(),
    project: target.project,
    root: target.root,
    path: target.path,
    name: target.name,
    label: `orphan  ${target.path}`,
    dry,
    presentation: {
      log: (...values) => lines.push(values.map(String).join(' ')),
      error: (...values) => errors.push(values.map(String).join(' ')),
      setExitCode: () => {},
      keptBranchLine: () => '',
    },
    keep: (line) => lines.push(line),
    keepHeld: (line) => lines.push(line),
    addHeld: () => {},
    lookupProjectChange: async () => lookup(),
    runsDirectory: target.runsDirectory,
  })
  return { result, lines, errors }
}

test('an expired own-locked orphan archives unlocked and retention later removes it', async () => {
  const folderId = newRecordId()
  const target = lockedFixture('own-lock-archive', `${PLATFORM_SLUG} ${folderId} e1`, folderId)
  try {
    const outcome = await prepare(target, async () => false)
    expect(outcome.result).toEqual({ action: 'continue', failed: false, released: true })
    expect(existsSync(target.path)).toBe(false)
    const archived = observedChangeWorktrees(worktreeListPorcelainZ(target.projectPath)).find(
      (worktree) => worktree.path !== target.projectPath,
    )
    expect(archived).toMatchObject({ locked: false })
    expect(archived?.path).toContain('archive/reader-clones')

    const pruned = pruneReaderCloneArchives({
      dryRun: false,
      runsDirectory: target.runsDirectory,
      nowMs: Date.now() + (READER_CLONE_ARCHIVE_RETENTION_DAYS + 1) * day,
      presentation: { log: () => {}, error: () => {} },
    })
    expect(pruned).toEqual({ deleted: 1, deferred: 0, kept: 0, failed: 0 })
    expect(existsSync(archived!.path)).toBe(false)
  } finally {
    rmSync(target.projectPath, { recursive: true, force: true })
  }
})

test.each([
  ['recorded change', 'recorded', false],
  ['failed lifecycle lookup', 'failed', true],
] as const)('%s keeps the expired tree and its own lock', async (_label, lookup, failed) => {
  const folderId = newRecordId()
  const reason = `${PLATFORM_SLUG} ${folderId} e2`
  const target = lockedFixture(`own-lock-${lookup}`, reason, folderId)
  try {
    const outcome = await prepare(target, async () => {
      if (lookup === 'failed') throw new Error('record unavailable')
      return true
    })
    expect(outcome.result).toEqual({ action: 'continue', failed, released: false })
    expect(
      observedChangeWorktree(worktreeListPorcelainZ(target.projectPath), target.path),
    ).toMatchObject({
      locked: true,
      lockReason: reason,
    })
    if (lookup === 'recorded') {
      expect(outcome.lines.join('\n')).toContain(folderId)
      expect(outcome.lines.join('\n')).toContain(`${PLATFORM_SLUG} change reconcile`)
    } else {
      expect(outcome.errors.join('\n')).toContain('record unavailable')
    }
  } finally {
    rmSync(target.projectPath, { recursive: true, force: true })
  }
})

test.each([
  ['foreign reason', 'person is working', undefined],
  ['no reason', null, undefined],
  ['mismatched own reason', 'mismatch', newRecordId()],
] as const)('%s is kept without a lifecycle lookup', async (_label, reasonShape, otherId) => {
  const folderId = newRecordId()
  const reason = reasonShape === 'mismatch' ? `${PLATFORM_SLUG} ${otherId} e1` : reasonShape
  const target = lockedFixture('foreign-lock', reason, folderId)
  let lookups = 0
  try {
    const outcome = await prepare(target, async () => {
      lookups++
      return false
    })
    expect(outcome.result).toEqual({ action: 'continue', failed: false, released: false })
    expect(lookups).toBe(0)
    expect(outcome.lines.join('\n')).toContain(
      `git -C ${target.projectPath} worktree unlock ${target.path}`,
    )
    expect(
      observedChangeWorktree(worktreeListPorcelainZ(target.projectPath), target.path),
    ).toMatchObject({
      locked: true,
      lockReason: reason,
    })
  } finally {
    rmSync(target.projectPath, { recursive: true, force: true })
  }
})

test('dry-run agrees that an absent own lock would archive and changes nothing', async () => {
  const folderId = newRecordId()
  const reason = `${PLATFORM_SLUG} ${folderId} e1`
  const target = lockedFixture('own-lock-dry', reason, folderId)
  try {
    const outcome = await prepare(target, async () => false, true)
    expect(outcome.result).toEqual({ action: 'continue', failed: false, released: true })
    expect(outcome.lines.join('\n')).toContain('would archive')
    expect(outcome.lines.join('\n')).toMatch(/expired \d{4}-\d{2}-\d{2}/)
    expect(
      observedChangeWorktree(worktreeListPorcelainZ(target.projectPath), target.path),
    ).toMatchObject({
      locked: true,
      lockReason: reason,
    })
  } finally {
    rmSync(target.projectPath, { recursive: true, force: true })
  }
})

test('a move failure after unlock restores the exact lock reason', () => {
  const folderId = newRecordId()
  const reason = `${PLATFORM_SLUG} ${folderId} e3`
  const target = lockedFixture('own-lock-relock', reason, folderId)
  const now = new Date('2026-12-25T12:00:00.000Z')
  const first = archiveDirectoryByPath({
    project: target.project.name,
    projectPath: target.projectPath,
    root: target.root,
    path: target.path,
    name: target.name,
    expectedKind: 'registered',
    permittedLockReason: reason,
    runsDirectory: target.runsDirectory,
    now,
  })
  if (!first.ok) throw new Error(first.error)
  git(['worktree', 'move', first.destination, target.path], target.projectPath)
  git(['worktree', 'lock', '--reason', reason, target.path], target.projectPath)
  writeFileSync(first.destination, 'destination collision\n')
  try {
    const failed = archiveDirectoryByPath({
      project: target.project.name,
      projectPath: target.projectPath,
      root: target.root,
      path: target.path,
      name: target.name,
      expectedKind: 'registered',
      permittedLockReason: reason,
      runsDirectory: target.runsDirectory,
      now,
    })
    expect(failed).toMatchObject({ ok: false, reason: 'write-failed' })
    expect(
      observedChangeWorktree(worktreeListPorcelainZ(target.projectPath), target.path),
    ).toMatchObject({
      locked: true,
      lockReason: reason,
    })
  } finally {
    rmSync(target.projectPath, { recursive: true, force: true })
  }
})
