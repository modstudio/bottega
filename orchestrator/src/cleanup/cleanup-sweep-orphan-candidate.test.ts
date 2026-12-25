import { expect, test } from 'bun:test'
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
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

const presentation = {
  log: () => {},
  error: () => {},
  setExitCode: () => {},
  keptBranchLine: String,
}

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
  ['standalone clone', 'standalone'],
  ['unreadable git pointer', 'unreadable-pointer'],
] as const)('%s is not called registered and is never archived', (_label, shape) => {
  const projectRecordId = newRecordId()
  const name = `orphan-registration-${projectRecordId}`
  const projectPath = join(dir, name)
  const path = join(projectPath, '.claude', 'worktrees', 'candidate')
  mkdirSync(path, { recursive: true })
  if (shape !== 'failed-listing') git(['init', '--initial-branch=main'], projectPath)
  if (shape === 'standalone') git(['init', '--initial-branch=main'], path)
  if (shape === 'unreadable-pointer') {
    writeFileSync(join(path, '.git'), 'gitdir: /missing/gitdir\n')
    chmodSync(join(path, '.git'), 0o000)
  }
  upsertProject({ recordId: projectRecordId, name, path: projectPath, settings: {} })
  const project = projectByName(name)!

  try {
    const decision = orphanCandidateDecision(path, project, `orphan ${path}`, false, presentation)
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
  const errors: string[] = []
  const project = projectByName(name)
  expect(project).not.toBeNull()

  const decision = orphanCandidateDecision(path, project!, `orphan  ${path}`, false, {
    log: () => {},
    error: (...values) => errors.push(values.join(' ')),
    setExitCode: () => {},
    keptBranchLine: String,
  })
  rmSync(projectPath, { recursive: true, force: true })

  expect(decision).toMatchObject({
    action: 'keep',
    line: expect.stringContaining('stray directory sweep owns archival'),
    failed: false,
    held: false,
  })
  expect(errors).toEqual([])
})

test('a finished clean shared reader clone is reclaimable', () => {
  const fixture = readerCloneFixture('orphan-clean-reader')
  const path = cloneReader(fixture.projectPath, `orch-${fixture.runId}`)
  try {
    expect(
      orphanCandidateDecision(path, fixture.project, `orphan ${path}`, false, presentation),
    ).toMatchObject({ action: 'reclaim', runId: fixture.runId })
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
    const decision = orphanCandidateDecision(
      path,
      fixture.project,
      `orphan ${path}`,
      false,
      presentation,
    )
    expect(decision).toMatchObject({
      action: 'keep',
      line: expect.stringContaining('1 commit exist only in this clone'),
      retention: { owner: 'unique work' },
    })
  } finally {
    rmSync(fixture.projectPath, { recursive: true, force: true })
  }
})

test('a standalone clone that is not a reader clone is kept and never archived', () => {
  const fixture = readerCloneFixture('orphan-standalone-clone')
  const path = cloneReader(fixture.projectPath, 'standalone')
  try {
    expect(
      orphanCandidateDecision(path, fixture.project, `orphan ${path}`, false, presentation),
    ).toMatchObject({
      action: 'keep',
      retention: { owner: 'failed observation: folder name and marker have no run UUID' },
    })
  } finally {
    rmSync(fixture.projectPath, { recursive: true, force: true })
  }
})

test('a marked plain-named reader clone is kept while its run is live', () => {
  const fixture = readerCloneFixture('orphan-marked-reader', 'asking')
  const path = cloneReader(fixture.projectPath, 'AB-1')
  writeFileSync(join(path, ORCH_RUN_MARKER), `${fixture.runId}\n${fixture.projectPath}\n`)
  try {
    expect(
      orphanCandidateDecision(path, fixture.project, `orphan ${path}`, false, presentation),
    ).toMatchObject({
      action: 'keep',
      line: 'live — kept',
      retention: { owner: fixture.runId },
    })
  } finally {
    rmSync(fixture.projectPath, { recursive: true, force: true })
  }
})
