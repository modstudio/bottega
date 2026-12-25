import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { newRecordId } from '../../../shared/record-id.ts'
import { addRun, dir } from '../../test/fixtures/store.ts'
import { db } from '../database/db.ts'
import { git } from '../git/git-environment.ts'
import { projectByName, upsertProject } from '../project/projects.ts'
import { archiveExpiringFilesystemOrphan } from './cleanup-sweep-orphan-archive.ts'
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

function archiveHeldFixture(
  target: ReturnType<typeof fixture>,
  cursorWorktrees: { number: number; workflow: string; project: string; worktree: string }[] = [],
) {
  const kept: string[] = []
  const result = archiveExpiringFilesystemOrphan({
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

test('a recorded pointer stops an expiring orphan archive', () => {
  const target = fixture('orphan-archive-pointer')
  const runId = addRun({ agent: 'codex', job: 'implement', status: 'ok' })
  db().query('UPDATE run SET worktree=? WHERE record_id=?').run(target.path, runId)
  try {
    const held = archiveHeldFixture(target)
    expect(held.result).toEqual({ archived: false, failed: false })
    expect(held.kept.join('\n')).toContain(runId)
  } finally {
    db().query('UPDATE run SET worktree=NULL WHERE record_id=?').run(runId)
    rmSync(target.projectPath, { recursive: true, force: true })
  }
})

test('a live run lease on the folder stops an expiring orphan archive', () => {
  const target = fixture('orphan-archive-live-run')
  const runId = addRun({ agent: 'codex', job: 'implement', status: 'asking' })
  db().query('UPDATE run SET worktree=? WHERE record_id=?').run(target.path, runId)
  try {
    const held = archiveHeldFixture(target)
    expect(held.result).toEqual({ archived: false, failed: false })
    expect(held.kept.join('\n')).toContain(runId)
    expect(existsSync(target.path)).toBe(true)
  } finally {
    db().query('UPDATE run SET worktree=NULL WHERE record_id=?').run(runId)
    rmSync(target.projectPath, { recursive: true, force: true })
  }
})

test('an open cursor stops an expiring orphan archive', () => {
  const target = fixture('orphan-archive-cursor')
  try {
    const held = archiveHeldFixture(target, [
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
    const held = archiveHeldFixture(target)
    expect(held.result).toEqual({ archived: false, failed: false })
    expect(held.kept.join('\n')).toContain('working directories inside')
  } finally {
    holder.kill()
    await holder.exited
    rmSync(target.projectPath, { recursive: true, force: true })
  }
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
    const decision = orphanCandidateDecision(path, projectByName(name)!, 'orphan', false, {
      log: () => {},
      error: () => {},
      setExitCode: () => {},
      keptBranchLine: String,
    })
    expect(decision).toMatchObject({ action: 'reclaim', runId, safe: { branch: '' } })
    expect(filesystemOrphanWorktree(path, projectPath, '', true)).toMatchObject({
      branch: '',
      source: 'clone',
    })
  } finally {
    rmSync(projectPath, { recursive: true, force: true })
  }
})
