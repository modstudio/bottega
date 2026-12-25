import { expect, test } from 'bun:test'
import {
  chmodSync,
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
import { newRecordId } from '../../../shared/record-id.ts'
import { addRun, dir } from '../../test/fixtures/store.ts'
import { git } from '../git/git-environment.ts'
import { projectByName, upsertProject } from '../project/projects.ts'
import { ORCH_RUN_MARKER } from '../worktree/worktree-attribution.ts'
import {
  observeNamedRunForSweep,
  orphanCandidateDecision,
} from './cleanup-sweep-orphan-candidate.ts'
import { archiveDirectoryByPath } from './worktree-directory-archive.ts'

function readerCloneFixture(label: string, status = 'ok') {
  const projectRecordId = newRecordId()
  const name = `${label}-${projectRecordId}`
  const projectPath = join(dir, name)
  mkdirSync(projectPath, { recursive: true })
  git(['init', '--initial-branch=main'], projectPath)
  writeFileSync(join(projectPath, 'tracked.txt'), 'base\n')
  git(['add', 'tracked.txt'], projectPath)
  git(
    ['-c', 'user.name=Orch Test', '-c', 'user.email=orch@example.invalid', 'commit', '-m', 'base'],
    projectPath,
  )
  upsertProject({ recordId: projectRecordId, name, path: projectPath, settings: {} })
  const runId = addRun({
    agent: 'codex',
    job: 'implement',
    status,
    projectRecordId,
  })
  return { project: projectByName(name)!, projectPath, runId }
}

function cloneReader(projectPath: string, name: string): string {
  const path = join(projectPath, '.claude', 'worktrees', name)
  mkdirSync(join(path, '..'), { recursive: true })
  git(['clone', '--shared', projectPath, path], dir)
  return path
}

function backdateTree(path: string, ageMs: number): void {
  const at = new Date(Date.now() - ageMs)
  for (const entry of readdirSync(path)) {
    const child = join(path, entry)
    const metadata = lstatSync(child)
    if (metadata.isDirectory() && !metadata.isSymbolicLink()) backdateTree(child, ageMs)
    utimesSync(child, at, at)
  }
  utimesSync(path, at, at)
}

test('named run observation keeps unknown project ownership separate from liveness', () => {
  const projectRecordId = newRecordId()
  const name = `orphan-candidate-${projectRecordId}`
  upsertProject({
    recordId: projectRecordId,
    name,
    path: join(dir, name),
    settings: {},
  })
  const otherProjectRecordId = newRecordId()
  upsertProject({
    recordId: otherProjectRecordId,
    name: `other-${name}`,
    path: join(dir, `other-${name}`),
    settings: {},
  })
  const runId = addRun({
    agent: 'codex',
    job: 'implement',
    status: 'ok',
    projectRecordId: otherProjectRecordId,
  })
  const project = projectByName(name)
  expect(project).not.toBeNull()

  const observation = observeNamedRunForSweep(`orch-${runId}`, project!, runId)
  expect(observation).toMatchObject({ outcome: 'unknown', runId })
  expect(observation.outcome === 'unknown' ? observation.reason : '').toContain(
    'does not match project',
  )
})

test.each([
  ['failed worktree listing', 'failed-listing'],
  ['unreadable git pointer', 'unreadable-pointer'],
] as const)('%s is not called registered and is never archived', (_label, shape) => {
  const projectRecordId = newRecordId()
  const name = `orphan-registration-${projectRecordId}`
  const projectPath = join(dir, name)
  const path = join(projectPath, '.claude', 'worktrees', 'candidate')
  mkdirSync(path, { recursive: true })
  if (shape !== 'failed-listing') git(['init', '--initial-branch=main'], projectPath)
  if (shape === 'unreadable-pointer') {
    writeFileSync(join(path, '.git'), 'gitdir: /missing/gitdir\n')
    chmodSync(join(path, '.git'), 0o000)
  }
  upsertProject({ recordId: projectRecordId, name, path: projectPath, settings: {} })
  const project = projectByName(name)!

  try {
    const decision = orphanCandidateDecision(path, project, false)
    expect(decision).toMatchObject({ action: 'keep' })
    if (decision.action !== 'keep') return
    expect(decision.line).not.toContain('registered worktree')
    expect(decision.retention).toHaveProperty('owner')
  } finally {
    if (shape === 'unreadable-pointer') chmodSync(join(path, '.git'), 0o600)
    rmSync(projectPath, { recursive: true, force: true })
  }
})

test('an unregistered marked folder is delegated to the expiring stray sweep', () => {
  const projectRecordId = newRecordId()
  const name = `orphan-candidate-decision-${projectRecordId}`
  const projectPath = join(dir, name)
  mkdirSync(projectPath, { recursive: true })
  git(['init', '--initial-branch=main'], projectPath)
  upsertProject({ recordId: projectRecordId, name, path: projectPath, settings: {} })
  const otherProjectRecordId = newRecordId()
  upsertProject({
    recordId: otherProjectRecordId,
    name: `other-${name}`,
    path: join(dir, `other-${name}`),
    settings: {},
  })
  const runId = addRun({
    agent: 'codex',
    job: 'implement',
    status: 'ok',
    projectRecordId: otherProjectRecordId,
  })
  const path = join(projectPath, '.claude', 'worktrees', `orch-${runId}`)
  mkdirSync(path, { recursive: true })
  writeFileSync(join(path, ORCH_RUN_MARKER), `${runId}\n${projectPath}\n`)
  const project = projectByName(name)
  expect(project).not.toBeNull()

  const decision = orphanCandidateDecision(path, project!, false)
  rmSync(projectPath, { recursive: true, force: true })

  expect(decision).toMatchObject({
    action: 'keep',
    line: expect.stringContaining('stray directory sweep owns archival'),
    failed: false,
    held: false,
  })
})

test('a finished clean shared reader clone is reclaimable', () => {
  const fixture = readerCloneFixture('orphan-clean-reader')
  const path = cloneReader(fixture.projectPath, `orch-${fixture.runId}`)
  try {
    expect(orphanCandidateDecision(path, fixture.project, false)).toMatchObject({
      action: 'reclaim',
      runId: fixture.runId,
    })
  } finally {
    rmSync(fixture.projectPath, { recursive: true, force: true })
  }
})

test('a shared reader clone with its own commit is kept as unique work', () => {
  const fixture = readerCloneFixture('orphan-unique-reader')
  const path = cloneReader(fixture.projectPath, `orch-${fixture.runId}`)
  writeFileSync(join(path, 'tracked.txt'), 'reader commit\n')
  git(['add', 'tracked.txt'], path)
  git(
    [
      '-c',
      'user.name=Orch Test',
      '-c',
      'user.email=orch@example.invalid',
      'commit',
      '-m',
      'reader-only',
    ],
    path,
  )
  try {
    const decision = orphanCandidateDecision(path, fixture.project, false)
    expect(decision).toMatchObject({
      action: 'keep',
      line: expect.stringContaining('1 commit exist only in this clone'),
      retention: { owner: 'unique work' },
    })
  } finally {
    rmSync(fixture.projectPath, { recursive: true, force: true })
  }
})

test('a recent standalone clone that is not a reader clone is kept until its expiry', () => {
  const fixture = readerCloneFixture('orphan-standalone-clone')
  const path = cloneReader(fixture.projectPath, 'standalone')
  writeFileSync(join(path, 'uncommitted.txt'), 'preserved\n')
  try {
    expect(orphanCandidateDecision(path, fixture.project, false)).toMatchObject({
      action: 'keep',
      retention: { expiresAt: expect.any(String) },
    })
    backdateTree(path, 8 * 24 * 60 * 60 * 1000)
    expect(orphanCandidateDecision(path, fixture.project, false)).toEqual({
      action: 'archive',
      kind: 'live-pointer',
    })
    const archived = archiveDirectoryByPath({
      project: fixture.project.name,
      projectPath: fixture.projectPath,
      root: join(fixture.projectPath, '.claude', 'worktrees'),
      path,
      name: 'standalone',
      expectedKind: 'live-pointer',
      runsDirectory: join(fixture.projectPath, 'state', 'runs'),
    })
    expect(archived.ok).toBe(true)
    if (archived.ok) expect(existsSync(join(archived.destination, 'uncommitted.txt'))).toBe(true)
  } finally {
    rmSync(fixture.projectPath, { recursive: true, force: true })
  }
})

test('a worktree owned by another repository is named and never archived', () => {
  const fixture = readerCloneFixture('orphan-foreign-owner')
  const foreign = join(dir, `foreign-${newRecordId()}`)
  const path = join(fixture.projectPath, '.claude', 'worktrees', 'foreign')
  mkdirSync(foreign, { recursive: true })
  git(['init', '--initial-branch=main'], foreign)
  writeFileSync(join(foreign, 'tracked.txt'), 'foreign\n')
  git(['add', 'tracked.txt'], foreign)
  git(
    ['-c', 'user.name=Orch Test', '-c', 'user.email=orch@example.invalid', 'commit', '-m', 'base'],
    foreign,
  )
  mkdirSync(join(path, '..'), { recursive: true })
  git(['worktree', 'add', '-b', 'foreign-worktree', path], foreign)
  backdateTree(path, 30 * 24 * 60 * 60 * 1000)
  const listedBefore = git(['worktree', 'list', '--porcelain'], foreign)
  try {
    expect(orphanCandidateDecision(path, fixture.project, false)).toMatchObject({
      action: 'keep',
      retention: { owner: `repository ${realpathSync(foreign)}` },
    })
    const archived = archiveDirectoryByPath({
      project: fixture.project.name,
      projectPath: fixture.projectPath,
      root: join(fixture.projectPath, '.claude', 'worktrees'),
      path,
      name: 'foreign',
      expectedKind: 'live-pointer',
    })
    expect(archived.ok).toBe(false)
    expect(git(['worktree', 'list', '--porcelain'], foreign)).toBe(listedBefore)
    expect(existsSync(path)).toBe(true)
  } finally {
    rmSync(fixture.projectPath, { recursive: true, force: true })
    rmSync(foreign, { recursive: true, force: true })
  }
})

test('a marked plain-named reader clone is kept while its run is live', () => {
  const fixture = readerCloneFixture('orphan-marked-reader', 'asking')
  const path = cloneReader(fixture.projectPath, 'AB-1')
  writeFileSync(join(path, ORCH_RUN_MARKER), `${fixture.runId}\n${fixture.projectPath}\n`)
  try {
    expect(orphanCandidateDecision(path, fixture.project, false)).toMatchObject({
      action: 'keep',
      line: 'live — kept',
      retention: { owner: fixture.runId },
    })
  } finally {
    rmSync(fixture.projectPath, { recursive: true, force: true })
  }
})

test('a registered run-named worktree expires, archives whole, and stays registered', () => {
  const fixture = readerCloneFixture('orphan-registered-expiry')
  const missingRunId = newRecordId()
  const path = join(fixture.projectPath, '.claude', 'worktrees', `orch-${missingRunId}`)
  mkdirSync(join(path, '..'), { recursive: true })
  git(['worktree', 'add', '-b', `missing-${missingRunId}`, path], fixture.projectPath)
  writeFileSync(join(path, 'uncommitted.txt'), 'preserved\n')
  try {
    backdateTree(path, 6 * 24 * 60 * 60 * 1000)
    expect(orphanCandidateDecision(path, fixture.project, false)).toMatchObject({
      action: 'keep',
      retention: { expiresAt: expect.any(String) },
    })

    backdateTree(path, 8 * 24 * 60 * 60 * 1000)
    expect(orphanCandidateDecision(path, fixture.project, false)).toEqual({
      action: 'archive',
      kind: 'registered',
    })
    const archived = archiveDirectoryByPath({
      project: `${fixture.project.name}-registered-name`,
      projectPath: fixture.projectPath,
      root: join(fixture.projectPath, '.claude', 'worktrees'),
      path,
      name: `orch-${missingRunId}`,
      expectedKind: 'registered',
      runsDirectory: join(fixture.projectPath, 'state', 'runs'),
    })
    if (!archived.ok) throw new Error(archived.error)
    expect(archived.destination).toContain(`${fixture.project.name}-registered-name`)
    expect(existsSync(join(archived.destination, 'uncommitted.txt'))).toBe(true)
    const listed = git(['worktree', 'list', '--porcelain'], fixture.projectPath)
    expect(listed).toContain(`worktree ${realpathSync(archived.destination)}`)
  } finally {
    rmSync(fixture.projectPath, { recursive: true, force: true })
  }
})

test('an ordinary unmarked registered worktree remains project-owned at any age', () => {
  const fixture = readerCloneFixture('orphan-project-owned')
  const path = join(fixture.projectPath, '.claude', 'worktrees', 'AB-1')
  mkdirSync(join(path, '..'), { recursive: true })
  git(['worktree', 'add', '-b', `ordinary-${newRecordId()}`, path], fixture.projectPath)
  backdateTree(path, 30 * 24 * 60 * 60 * 1000)
  try {
    expect(orphanCandidateDecision(path, fixture.project, false)).toMatchObject({
      action: 'keep',
      retention: { owner: `project ${fixture.project.name}` },
    })
  } finally {
    rmSync(fixture.projectPath, { recursive: true, force: true })
  }
})

test('a locked registered worktree is refused with the command that clears its lock', () => {
  const fixture = readerCloneFixture('orphan-locked')
  const runId = newRecordId()
  const path = join(fixture.projectPath, '.claude', 'worktrees', `orch-${runId}`)
  mkdirSync(join(path, '..'), { recursive: true })
  git(['worktree', 'add', '-b', `locked-${runId}`, path], fixture.projectPath)
  git(['worktree', 'lock', path], fixture.projectPath)
  try {
    const archived = archiveDirectoryByPath({
      project: fixture.project.name,
      projectPath: fixture.projectPath,
      root: join(fixture.projectPath, '.claude', 'worktrees'),
      path,
      name: `orch-${runId}`,
      expectedKind: 'registered',
      runsDirectory: join(fixture.projectPath, 'state', 'runs'),
    })
    expect(archived).toMatchObject({ ok: false, reason: 'refused' })
    if (!archived.ok) {
      expect(archived.error).toContain('locked with reason none')
      expect(archived.error).toContain(`git -C ${fixture.projectPath} worktree unlock ${path}`)
    }
    expect(existsSync(path)).toBe(true)
  } finally {
    rmSync(fixture.projectPath, { recursive: true, force: true })
  }
})

test('a tree whose run belongs to another project expires unless a later turn is alive', () => {
  const fixture = readerCloneFixture('orphan-other-project')
  const otherProjectRecordId = newRecordId()
  const otherName = `orphan-other-owner-${otherProjectRecordId}`
  upsertProject({
    recordId: otherProjectRecordId,
    name: otherName,
    path: join(dir, otherName),
    settings: {},
  })
  const runId = addRun({
    agent: 'codex',
    job: 'implement',
    status: 'ok',
    projectRecordId: otherProjectRecordId,
  })
  const path = cloneReader(fixture.projectPath, `orch-${runId}`)
  try {
    expect(orphanCandidateDecision(path, fixture.project, false)).toMatchObject({
      action: 'keep',
      failed: false,
      retention: { expiresAt: expect.any(String) },
    })
    backdateTree(path, 8 * 24 * 60 * 60 * 1000)
    expect(orphanCandidateDecision(path, fixture.project, false)).toEqual({
      action: 'archive',
      kind: 'live-pointer',
    })
    addRun({
      agent: 'codex',
      job: 'implement',
      status: 'asking',
      parent: runId,
      turn: 2,
      projectRecordId: otherProjectRecordId,
    })
    expect(orphanCandidateDecision(path, fixture.project, false)).toMatchObject({
      action: 'keep',
      retention: { owner: runId },
    })
  } finally {
    rmSync(fixture.projectPath, { recursive: true, force: true })
  }
})
