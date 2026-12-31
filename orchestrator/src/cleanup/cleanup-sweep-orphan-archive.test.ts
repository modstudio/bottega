import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { newRecordId } from '../../../shared/record-id.ts'
import { addRun, dir } from '../../test/fixtures/store.ts'
import { db } from '../database/db.ts'
import { git } from '../git/git-environment.ts'
import { projectByName, upsertProject } from '../project/projects.ts'
import {
  archiveExpiringFilesystemOrphan,
  recordedChangeDryRunLine,
  recordedChangeReleaseDecision,
} from './cleanup-sweep-orphan-archive.ts'
import { orphanCandidateDecision } from './cleanup-sweep-orphan-candidate.ts'
import { filesystemOrphanWorktree } from './cleanup-sweep-orphan-flow.ts'

function fixture(label: string) {
  const projectRecordId = newRecordId()
  const name = `${label}-${projectRecordId}`
  const projectPath = join(dir, name)
  const root = join(projectPath, '.claude', 'worktrees')
  const path = join(root, 'standalone')
  mkdirSync(path, { recursive: true })
  git(['init', '--initial-branch=main'], projectPath)
  git(['init', '--initial-branch=main'], path)
  upsertProject({ recordId: projectRecordId, name, path: projectPath, settings: {} })
  return { project: projectByName(name)!, projectPath, root, path }
}

async function archiveHeldFixture(
  target: ReturnType<typeof fixture>,
  cursorWorktrees: { number: number; workflow: string; project: string; worktree: string }[] = [],
) {
  const kept: string[] = []
  const result = await archiveExpiringFilesystemOrphan({
    database: db(),
    project: target.project,
    root: target.root,
    path: target.path,
    name: 'standalone',
    label: `orphan ${target.path}`,
    kind: 'live-pointer',
    cursorWorktrees,
    keep: (line) => kept.push(line),
    log: () => {},
    error: () => {},
  })
  return { result, kept }
}

test('a recorded pointer stops an expiring orphan archive', async () => {
  const target = fixture('orphan-archive-pointer')
  const runId = addRun({ agent: 'codex', job: 'implement', status: 'ok' })
  db().query('UPDATE run SET worktree=? WHERE record_id=?').run(target.path, runId)
  try {
    const held = await archiveHeldFixture(target)
    expect(held.result).toEqual({ archived: false, failed: false })
    expect(held.kept.join('\n')).toContain(runId)
  } finally {
    db().query('UPDATE run SET worktree=NULL WHERE record_id=?').run(runId)
    rmSync(target.projectPath, { recursive: true, force: true })
  }
})

test('a live run lease on the folder stops an expiring orphan archive', async () => {
  const target = fixture('orphan-archive-live-run')
  const runId = addRun({ agent: 'codex', job: 'implement', status: 'asking' })
  db().query('UPDATE run SET worktree=? WHERE record_id=?').run(target.path, runId)
  try {
    const held = await archiveHeldFixture(target)
    expect(held.result).toEqual({ archived: false, failed: false })
    expect(held.kept.join('\n')).toContain(runId)
    expect(existsSync(target.path)).toBe(true)
  } finally {
    db().query('UPDATE run SET worktree=NULL WHERE record_id=?').run(runId)
    rmSync(target.projectPath, { recursive: true, force: true })
  }
})

test('an open cursor stops an expiring orphan archive', async () => {
  const target = fixture('orphan-archive-cursor')
  try {
    const held = await archiveHeldFixture(target, [
      {
        number: 17,
        workflow: 'implement',
        project: target.project.name,
        worktree: target.path,
      },
    ])
    expect(held.result).toEqual({ archived: false, failed: false })
    expect(held.kept.join('\n')).toContain('named by an open cursor or live run')
  } finally {
    rmSync(target.projectPath, { recursive: true, force: true })
  }
})

test('a process working inside stops an expiring orphan archive', async () => {
  const target = fixture('orphan-archive-process')
  const holder = Bun.spawn(['sleep', '20'], { cwd: target.path })
  await Bun.sleep(50)
  try {
    const held = await archiveHeldFixture(target)
    expect(held.result).toEqual({ archived: false, failed: false })
    expect(held.kept.join('\n')).toContain('working directories inside')
  } finally {
    holder.kill()
    await holder.exited
    rmSync(target.projectPath, { recursive: true, force: true })
  }
})

test.each([
  [
    'released',
    {
      matched: true,
      result: { reports: [{ changeId: 'change', changeKey: 'flow 7', kind: 'released' }] },
    },
    { action: 'released', name: 'flow 7' },
  ],
  [
    'kept',
    {
      matched: true,
      result: {
        reports: [
          {
            changeId: 'change',
            changeKey: 'flow 7',
            kind: 'keep',
            reason: 'live claim',
            remedy: 'stop claimant',
          },
        ],
      },
    },
    { action: 'keep', detail: 'live claim; stop claimant', failed: false },
  ],
  [
    'stopped',
    {
      matched: true,
      result: {
        reports: [
          { changeId: 'change', changeKey: 'flow 7', kind: 'stop', reason: 'write failed' },
        ],
      },
    },
    { action: 'keep', detail: 'flow 7 release stopped (stop): write failed', failed: true },
  ],
  [
    'unmatched',
    { matched: false },
    {
      action: 'keep',
      detail: 'change change was recorded but its release path did not match the tree',
      failed: true,
    },
  ],
] as const)('maps a %s change release outcome', (_label, result, expected) => {
  expect(recordedChangeReleaseDecision('change', result)).toMatchObject(expected)
})

test('a recorded-change dry run says it would hand off and preserves the expiry date', () => {
  expect(
    recordedChangeDryRunLine(
      'orphan tree',
      'change',
      'would archive on this pass; expired 2026-12-17',
    ),
  ).toBe("orphan tree  would hand change change's tree to its release path; expired 2026-12-17")
})

test('a finished reader clone on a detached head is reclaimable without a branch', () => {
  const projectRecordId = newRecordId()
  const name = `orphan-detached-${projectRecordId}`
  const projectPath = join(dir, name)
  mkdirSync(projectPath, { recursive: true })
  git(['init', '--initial-branch=main'], projectPath)
  git(
    [
      '-c',
      'user.name=Orch Test',
      '-c',
      'user.email=orch@example.invalid',
      'commit',
      '--allow-empty',
      '-m',
      'base',
    ],
    projectPath,
  )
  upsertProject({ recordId: projectRecordId, name, path: projectPath, settings: {} })
  const runId = addRun({ agent: 'codex', job: 'review-lens', status: 'ok', projectRecordId })
  const path = join(projectPath, '.claude', 'worktrees', `orch-${runId}`)
  mkdirSync(join(path, '..'), { recursive: true })
  git(['clone', '--shared', projectPath, path], dir)
  git(['checkout', '--detach'], path)
  try {
    const decision = orphanCandidateDecision(path, projectByName(name)!, false)
    expect(decision).toMatchObject({ action: 'reclaim', runId, safe: { branch: '' } })
    expect(filesystemOrphanWorktree(path, projectPath, '', true)).toMatchObject({
      branch: '',
      source: 'clone',
    })
  } finally {
    rmSync(projectPath, { recursive: true, force: true })
  }
})
