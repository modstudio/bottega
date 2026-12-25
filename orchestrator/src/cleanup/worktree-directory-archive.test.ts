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
import { addRun, dir } from '../../test/fixtures/store.ts'
import { db } from '../database/db.ts'
import { git, worktreeListPorcelainZ } from '../git/git-environment.ts'
import { projectByName, upsertProject } from '../project/projects.ts'
import { observedChangeWorktree, observedChangeWorktrees } from '../worktree/worktree-inventory.ts'
import { prepareFilesystemOrphanCandidate } from './cleanup-sweep-orphan-flow.ts'
import type { ReleaseRecordedChangeTree } from './cleanup-sweep-orphan-archive.ts'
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

function lockedFixture(
  label: string,
  lockReason: string | null,
  folderId = newRecordId(),
  expired = true,
) {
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
  if (expired) backdateTree(path)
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
  releaseRecordedChangeTree?: ReleaseRecordedChangeTree,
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
    releaseRecordedChangeTree,
    runsDirectory: target.runsDirectory,
  })
  return { result, lines, errors }
}

function releaseResult(
  changeId: string,
  kind: string,
  reason?: string,
  remedy?: string,
): Awaited<ReturnType<ReleaseRecordedChangeTree>> {
  return {
    matched: true,
    result: {
      durationMs: 0,
      cwdScanMs: 0,
      outcomes: { [kind]: 1 },
      reports: [{ changeId, changeKey: 'DEV-fixture', kind, reason, remedy }],
      maintenance: [],
    },
  }
}

test('an expired own-locked orphan archives unlocked and retention later removes it', async () => {
  const folderId = newRecordId()
  const target = lockedFixture('own-lock-archive', `${PLATFORM_SLUG} ${folderId} e1`, folderId)
  let releases = 0
  try {
    const outcome = await prepare(
      target,
      async () => false,
      false,
      async () => {
        releases++
        return releaseResult(folderId, 'released')
      },
    )
    expect(outcome.result).toEqual({ action: 'continue', failed: false, released: true })
    expect(releases).toBe(0)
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

test('a failed lifecycle lookup keeps the expired tree and its own lock', async () => {
  const folderId = newRecordId()
  const reason = `${PLATFORM_SLUG} ${folderId} e2`
  const target = lockedFixture('own-lock-failed', reason, folderId)
  try {
    const outcome = await prepare(target, async () => {
      throw new Error('record unavailable')
    })
    expect(outcome.result).toEqual({ action: 'continue', failed: true, released: false })
    expect(
      observedChangeWorktree(worktreeListPorcelainZ(target.projectPath), target.path),
    ).toMatchObject({
      locked: true,
      lockReason: reason,
    })
    expect(outcome.errors.join('\n')).toContain('record unavailable')
  } finally {
    rmSync(target.projectPath, { recursive: true, force: true })
  }
})

test('a released recorded change counts the orphan as released', async () => {
  const folderId = newRecordId()
  const target = lockedFixture('recorded-released', `${PLATFORM_SLUG} ${folderId} e2`, folderId)
  const paths: string[] = []
  try {
    const outcome = await prepare(
      target,
      async () => true,
      false,
      async ({ path }) => {
        paths.push(path)
        return releaseResult(folderId, 'released')
      },
    )
    expect(outcome.result).toEqual({ action: 'continue', failed: false, released: true })
    expect(paths).toEqual([target.path])
    expect(outcome.lines.join('\n')).toContain(`through change ${folderId}`)
  } finally {
    rmSync(target.projectPath, { recursive: true, force: true })
  }
})

test('a kept recorded change uses the release service reason and remedy without failing', async () => {
  const folderId = newRecordId()
  const target = lockedFixture('recorded-kept', `${PLATFORM_SLUG} ${folderId} e2`, folderId)
  try {
    const outcome = await prepare(
      target,
      async () => true,
      false,
      async () => releaseResult(folderId, 'keep', 'live claim', 'stop the claimant'),
    )
    expect(outcome.result).toEqual({ action: 'continue', failed: false, released: false })
    expect(outcome.lines.join('\n')).toContain('kept: live claim; stop the claimant')
    expect(outcome.errors).toEqual([])
  } finally {
    rmSync(target.projectPath, { recursive: true, force: true })
  }
})

test('a stopped recorded change release is kept and counted as failed', async () => {
  const folderId = newRecordId()
  const target = lockedFixture('recorded-stopped', `${PLATFORM_SLUG} ${folderId} e2`, folderId)
  try {
    const outcome = await prepare(
      target,
      async () => true,
      false,
      async () => releaseResult(folderId, 'stop', 'hosted write failed', 'retry reconcile'),
    )
    expect(outcome.result).toEqual({ action: 'continue', failed: true, released: false })
    expect(outcome.errors.join('\n')).toContain('hosted write failed; retry reconcile')
  } finally {
    rmSync(target.projectPath, { recursive: true, force: true })
  }
})

test('a thrown recorded change release is kept and counted as failed', async () => {
  const folderId = newRecordId()
  const target = lockedFixture('recorded-thrown', `${PLATFORM_SLUG} ${folderId} e2`, folderId)
  try {
    const outcome = await prepare(
      target,
      async () => true,
      false,
      async () => {
        throw new Error('release unavailable')
      },
    )
    expect(outcome.result).toEqual({ action: 'continue', failed: true, released: false })
    expect(outcome.errors.join('\n')).toContain('release threw: release unavailable')
  } finally {
    rmSync(target.projectPath, { recursive: true, force: true })
  }
})

test('an unmatched recorded change release is kept and counted as failed', async () => {
  const folderId = newRecordId()
  const target = lockedFixture('recorded-unmatched', `${PLATFORM_SLUG} ${folderId} e2`, folderId)
  try {
    const outcome = await prepare(
      target,
      async () => true,
      false,
      async () => ({ matched: false }),
    )
    expect(outcome.result).toEqual({ action: 'continue', failed: true, released: false })
    expect(outcome.errors.join('\n')).toContain('was recorded but its release path did not match')
  } finally {
    rmSync(target.projectPath, { recursive: true, force: true })
  }
})

test('a recorded change dry run describes the handoff without calling release', async () => {
  const folderId = newRecordId()
  const target = lockedFixture('recorded-dry', `${PLATFORM_SLUG} ${folderId} e2`, folderId)
  let releases = 0
  try {
    const outcome = await prepare(
      target,
      async () => true,
      true,
      async () => {
        releases++
        return releaseResult(folderId, 'released')
      },
    )
    expect(outcome.result).toEqual({ action: 'continue', failed: false, released: false })
    expect(releases).toBe(0)
    expect(outcome.lines.join('\n')).toContain(
      `would hand change ${folderId}'s tree to its release path`,
    )
    expect(outcome.lines.join('\n')).toMatch(/expired \d{4}-\d{2}-\d{2}/)
    expect(outcome.lines.join('\n')).not.toContain('released orphan')
  } finally {
    rmSync(target.projectPath, { recursive: true, force: true })
  }
})

test('a new hold after lookup prevents the recorded change release handoff', async () => {
  const folderId = newRecordId()
  const target = lockedFixture('recorded-recheck', `${PLATFORM_SLUG} ${folderId} e2`, folderId)
  const runId = addRun({ agent: 'codex', job: 'late hold', status: 'asking' })
  let releases = 0
  try {
    const outcome = await prepare(
      target,
      async () => {
        db().query('UPDATE run SET worktree=? WHERE record_id=?').run(target.path, runId)
        return true
      },
      false,
      async () => {
        releases++
        return releaseResult(folderId, 'released')
      },
    )
    expect(outcome.result).toEqual({ action: 'continue', failed: false, released: false })
    expect(releases).toBe(0)
    expect(outcome.lines.join('\n')).toContain('claimed by run(s)')
  } finally {
    db().query('UPDATE run SET worktree=NULL WHERE record_id=?').run(runId)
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
  let releases = 0
  try {
    const outcome = await prepare(
      target,
      async () => {
        lookups++
        return false
      },
      false,
      async () => {
        releases++
        return releaseResult(folderId, 'released')
      },
    )
    expect(outcome.result).toEqual({ action: 'continue', failed: false, released: false })
    expect(lookups).toBe(0)
    expect(releases).toBe(0)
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

test('an unexpired recorded change tree never calls its release service', async () => {
  const folderId = newRecordId()
  const target = lockedFixture(
    'recorded-unexpired',
    `${PLATFORM_SLUG} ${folderId} e2`,
    folderId,
    false,
  )
  let lookups = 0
  let releases = 0
  try {
    const outcome = await prepare(
      target,
      async () => {
        lookups++
        return true
      },
      false,
      async () => {
        releases++
        return releaseResult(folderId, 'released')
      },
    )
    expect(outcome.result).toEqual({ action: 'continue', failed: false, released: false })
    expect(lookups).toBe(0)
    expect(releases).toBe(0)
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
