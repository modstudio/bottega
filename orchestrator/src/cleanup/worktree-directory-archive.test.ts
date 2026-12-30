import { expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { dir } from '../../test/fixtures/store.ts'
import { db } from '../database/db.ts'
import { git, worktreeListPorcelainZ } from '../git/git-environment.ts'
import { projectByName, upsertProject } from '../project/projects.ts'
import { observedChangeWorktree } from '../worktree/worktree-inventory.ts'
import { archiveExpiringFilesystemOrphan } from './cleanup-sweep-orphan-archive.ts'
import { archiveDirectoryByPath } from './worktree-directory-archive.ts'

function lockedFixture(label: string) {
  const folderId = newRecordId()
  const projectRecordId = newRecordId()
  const name = `${label}-${projectRecordId}`
  const spelledProjectPath = join(dir, name)
  mkdirSync(spelledProjectPath, { recursive: true })
  const projectPath = realpathSync(spelledProjectPath)
  const root = join(projectPath, '.claude', 'worktrees')
  const path = join(root, `orch-${folderId}`)
  const lockReason = `${PLATFORM_SLUG} ${folderId} e1`
  git(['init', '--initial-branch=main'], projectPath)
  writeFileSync(join(projectPath, 'tracked.txt'), 'base\n')
  git(['add', 'tracked.txt'], projectPath)
  git(
    ['-c', 'user.name=Orch Test', '-c', 'user.email=orch@example.invalid', 'commit', '-m', 'base'],
    projectPath,
  )
  mkdirSync(root, { recursive: true })
  git(['worktree', 'add', '-b', `fixture-${folderId}`, path], projectPath)
  git(['worktree', 'lock', '--reason', lockReason, path], projectPath)
  upsertProject({ recordId: projectRecordId, name, path: projectPath, settings: {} })
  return {
    project: projectByName(name)!,
    projectPath,
    root,
    path,
    name: `orch-${folderId}`,
    lockReason,
    runsDirectory: join(projectPath, 'state', 'runs'),
  }
}

function archive(target: ReturnType<typeof lockedFixture>, now = new Date()) {
  return archiveDirectoryByPath({
    project: target.project.name,
    projectPath: target.projectPath,
    root: target.root,
    path: target.path,
    name: target.name,
    expectedKind: 'registered',
    permittedLockReason: target.lockReason,
    runsDirectory: target.runsDirectory,
    now,
  })
}

test('an owned lock is released for the archive move and stays unlocked', () => {
  const target = lockedFixture('owned-lock-archive')
  try {
    const result = archive(target)
    if (!result.ok) throw new Error(result.error)
    expect(existsSync(target.path)).toBe(false)
    expect(
      observedChangeWorktree(worktreeListPorcelainZ(target.projectPath), result.destination),
    ).toMatchObject({ locked: false })
  } finally {
    rmSync(target.projectPath, { recursive: true, force: true })
  }
})

test('a failed move after unlock restores the exact observed lock reason', () => {
  const target = lockedFixture('owned-lock-relock')
  const now = new Date('2026-12-25T12:00:00.000Z')
  try {
    const first = archive(target, now)
    if (!first.ok) throw new Error(first.error)
    git(['worktree', 'move', first.destination, target.path], target.projectPath)
    git(['worktree', 'lock', '--reason', target.lockReason, target.path], target.projectPath)
    writeFileSync(first.destination, 'destination collision\n')
    expect(archive(target, now)).toMatchObject({ ok: false, reason: 'write-failed' })
    expect(
      observedChangeWorktree(worktreeListPorcelainZ(target.projectPath), target.path),
    ).toMatchObject({ locked: true, lockReason: target.lockReason })
  } finally {
    rmSync(target.projectPath, { recursive: true, force: true })
  }
})

async function sweepLocked(
  target: ReturnType<typeof lockedFixture>,
  ports: Pick<
    Parameters<typeof archiveExpiringFilesystemOrphan>[0],
    'lookupProjectChange' | 'releaseRecordedChangeTree'
  >,
) {
  const errors: string[] = []
  const result = await archiveExpiringFilesystemOrphan({
    database: db(),
    project: target.project,
    root: target.root,
    path: target.path,
    name: target.name,
    label: `orphan ${target.path}`,
    kind: 'registered',
    cursorWorktrees: [],
    runsDirectory: target.runsDirectory,
    ...ports,
    keep: () => {},
    log: () => {},
    error: (line) => errors.push(line),
  })
  return { result, errors: errors.join('\n') }
}

test('a thrown recorded-change release leaves the tree and its lock on disk', async () => {
  const target = lockedFixture('recorded-release-throws')
  try {
    const swept = await sweepLocked(target, {
      lookupProjectChange: async () => true,
      releaseRecordedChangeTree: async () => {
        throw new Error('release unavailable')
      },
    })
    expect(swept.result).toEqual({ archived: false, failed: true })
    expect(swept.errors).toContain('release threw: release unavailable')
    expect(
      observedChangeWorktree(worktreeListPorcelainZ(target.projectPath), target.path),
    ).toMatchObject({ locked: true, lockReason: target.lockReason })
  } finally {
    rmSync(target.projectPath, { recursive: true, force: true })
  }
})

test('a lock removed during the change lookup keeps the tree where it is', async () => {
  const target = lockedFixture('lock-changed-in-lookup')
  let released = 0
  try {
    const swept = await sweepLocked(target, {
      lookupProjectChange: async () => {
        git(['worktree', 'unlock', target.path], target.projectPath)
        return true
      },
      releaseRecordedChangeTree: async () => {
        released++
        return { matched: false }
      },
    })
    expect(swept.result).toEqual({ archived: false, failed: true })
    expect(swept.errors).toContain('lock changed')
    expect(released).toBe(0)
    expect(existsSync(target.path)).toBe(true)
  } finally {
    rmSync(target.projectPath, { recursive: true, force: true })
  }
})

test.each([true, false])('archive handles a cross-device move with renameOnly=%s', (renameOnly) => {
  const target = lockedFixture('cross-device-archive')
  const path = join(target.root, 'unregistered')
  mkdirSync(path)
  writeFileSync(join(path, 'valuable'), 'original')
  const rename = spyOn(fs, 'renameSync').mockImplementation(() => {
    throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' })
  })
  try {
    const result = archiveDirectoryByPath({
      ...target,
      project: target.project.name,
      path,
      name: 'unregistered',
      expectedKind: 'unregistered',
      renameOnly,
    })
    if (renameOnly) {
      expect(result).toMatchObject({ ok: false, error: 'cross-device link' })
      expect(readFileSync(join(path, 'valuable'), 'utf8')).toBe('original')
    } else {
      expect(result.ok).toBe(true)
      if (!result.ok) throw new Error(result.error)
      expect(readFileSync(join(result.destination, 'valuable'), 'utf8')).toBe('original')
      expect(existsSync(path)).toBe(false)
    }
  } finally {
    rename.mockRestore()
    rmSync(target.projectPath, { recursive: true, force: true })
  }
})
