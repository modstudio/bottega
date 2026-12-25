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
