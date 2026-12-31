import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  addProject,
  git,
  gitRepository,
  removeGitRepository,
} from '../../test/fixtures/offline-branch-landing.ts'
import { db } from '../database/db.ts'
import {
  DEFAULT_LOCAL_PROJECT_NAME,
  defaultLocalProjectPath,
} from '../database/project-register-store.ts'
import { machineId } from '../record/machine-identity.ts'
import { localLifecycleClient } from '../record/record-lifecycle-local.ts'
import { expectsRepository } from './reconcile-maintenance.ts'
import { reconcileMachineChangeTrees } from './reconciler-adapter.ts'

test('reconcile holds a project with no Git inventory and releases another project’s tree', async () => {
  const project = 'no-git-inventory'
  const directory = mkdtempSync(join(tmpdir(), project))
  const repository = gitRepository('reconcile-inventory')
  const oldSession = process.env.CLAUDE_CODE_SESSION_ID
  const session = 'reconcile-inventory-test'
  process.env.CLAUDE_CODE_SESSION_ID = session

  addProject(project, directory)
  const projectId = addProject('reconcile-inventory', repository)
  try {
    const branch = 'DEV-15-work'
    git(repository, 'branch', branch)
    git(repository, 'update-ref', 'refs/remotes/origin/main', 'HEAD')

    const client = localLifecycleClient(db(true))
    const destination = { destinationSpaceId: '' }
    const change = await client.openLifecycleChange(
      { projectId, taskKey: 'DEV-15', mode: 'default' },
      destination,
    )
    const machine = machineId()
    const lease = await client.takeLifecycleLease(
      change.id,
      { session, machine, ttlSeconds: 60 },
      destination,
    )
    await client.writeLifecycleResourceIntent(
      change.id,
      {
        session,
        machine,
        epoch: lease.epoch,
        kind: 'tree',
        path: `${repository}-missing-tree`,
        branch,
        desired: 'released',
        observed: 'present',
      },
      destination,
    )

    const result = await reconcileMachineChangeTrees({ readTreeHolders: async () => () => [] })
    expect(result.maintenance.find((entry) => entry.project === project)).toMatchObject({
      kind: 'held',
      reason: expect.stringContaining(directory),
      remedy: `inspect ${PLATFORM_SLUG} project list`,
    })
    expect(result.maintenance.find((entry) => entry.project === project)?.reason).toContain(
      'not a git repository',
    )
    expect(result.outcomes.released).toBe(1)
    expect(
      (await client.listLifecycleResources({ changeId: change.id }, destination)).items,
    ).toEqual([expect.objectContaining({ observed: 'absent' })])
  } finally {
    if (oldSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID
    else process.env.CLAUDE_CODE_SESSION_ID = oldSession
    rmSync(directory, { recursive: true, force: true })
    removeGitRepository(repository)
  }
})

test('only the untouched fresh-install project is expected to hold no repository', () => {
  const path = defaultLocalProjectPath()
  const directory = mkdtempSync(join(tmpdir(), 'other-project'))
  try {
    expect(expectsRepository({ name: DEFAULT_LOCAL_PROJECT_NAME, path })).toBeFalse()
    expect(expectsRepository({ name: 'renamed', path })).toBeTrue()
    expect(expectsRepository({ name: DEFAULT_LOCAL_PROJECT_NAME, path: directory })).toBeTrue()
    mkdirSync(join(path, '.git'), { recursive: true })
    expect(expectsRepository({ name: DEFAULT_LOCAL_PROJECT_NAME, path })).toBeTrue()
  } finally {
    rmSync(join(path, '.git'), { recursive: true, force: true })
    rmSync(directory, { recursive: true, force: true })
  }
})
