import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import {
  addProject,
  git,
  gitRepository,
  removeGitRepository,
} from '../../test/fixtures/offline-branch-landing.ts'
import { db } from '../database/db.ts'
import { reconcileMachineChangeTrees } from '../lifecycle/reconciler-adapter.ts'
import { machineId } from '../record/machine-identity.ts'
import { localLifecycleClient } from '../record/record-lifecycle-local.ts'
import { seedDefinitions } from '../workflow/flow-command-contract.fixture.ts'
import { assignFlowTask } from '../workflow/flow-task.ts'
import { createHookTree } from './tree.ts'
import { treeCreateCommand } from './tree-commands.ts'

const session = 'flow-review-test'
const destination = { destinationSpaceId: '' }

describe('flow review worktree', () => {
  let repo: string
  let projectId: string
  let previous: string | undefined
  const project = 'flow-review-tree'

  beforeEach(() => {
    previous = process.env.CLAUDE_CODE_SESSION_ID
    process.env.CLAUDE_CODE_SESSION_ID = session
    repo = gitRepository('flow-review')
    projectId = addProject(project, repo)
    const sample = new Database(join(repo, 'base.sqlite'), { create: true })
    sample.exec("CREATE TABLE proof (value TEXT); INSERT INTO proof VALUES ('seeded')")
    sample.close()
    writeFileSync(join(repo, '.gitignore'), '/t_*\n')
    const recipePath = `${PLATFORM_SLUG}.jsonc`
    writeFileSync(
      join(repo, recipePath),
      JSON.stringify({
        worktree: {
          allocate: {
            ports: ['web'],
            databases: {
              app: {
                name: 'app.sqlite',
                engine: 'sqlite',
                provision: { from: 'base.sqlite', connection: { key: 'UNUSED' } },
              },
            },
          },
          create: [],
        },
      }),
    )
    git(repo, 'add', recipePath, 'base.sqlite', '.gitignore')
    git(repo, 'commit', '-m', 'tracked recipe')
    git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    db().run('UPDATE project SET settings=? WHERE record_id=?', [
      JSON.stringify({ trunk: 'main', worktree: { branch: '{key}-orch-{id}', recipePath } }),
      projectId,
    ])
  })

  afterEach(() => {
    if (previous === undefined) delete process.env.CLAUDE_CODE_SESSION_ID
    else process.env.CLAUDE_CODE_SESSION_ID = previous
    removeGitRepository(repo)
  })

  async function open(owner = session) {
    const store = localLifecycleClient()
    const pin = { workflowVersionId: newRecordId(), catalogueVersionId: newRecordId() }
    seedDefinitions(db(), pin)
    const flow = await store.openLifecycleFlow(
      { projectId, session: owner, machine: machineId() },
      destination,
    )
    const fence = { session: owner, epoch: flow.epoch }
    const position = await store.moveLifecycleFlow(
      flow.id,
      {
        ...fence,
        pin: { ...pin, arguments: {}, stepPlan: null },
        open: { step: 'first', stage: 'explore', idempotencyKey: 'first' },
      },
      destination,
    )
    const create = () =>
      createHookTree({ cwd: repo, name: 'review', cursor: flow.number!, base: 'HEAD' })
    const resources = async () =>
      (await store.listLifecycleResources({ changeId: flow.id }, destination)).items
    const close = () =>
      store.moveLifecycleFlow(
        flow.id,
        {
          ...fence,
          close: {
            attemptId: position.attempt!.id,
            status: 'done',
            outputs: {},
            endedAt: new Date().toISOString(),
          },
        },
        destination,
      )
    return { store, flow, fence, create, resources, close }
  }

  const sweep = (id: string) =>
    reconcileMachineChangeTrees({
      selector: id,
      readTreeHolders: async () => () => [],
    })

  const assign = (key: string) =>
    assignFlowTask({
      project,
      key,
      session,
      database: db(),
      kind: 'fix',
      lookup: async () => ({ key, project, record_id: newRecordId(), status_category: 'open' }),
    })

  function runCount() {
    return db().query('SELECT COUNT(*) AS count FROM run WHERE project_record_id=?').get(projectId)
  }

  test('repeated creation, sweep, task assignment, and finish preserve the same tree until release', async () => {
    const flow = await open()
    const tree = await flow.create()
    expect(tree.branch).toBe(`flow-${flow.flow.number}-orch-${flow.flow.id}`)
    const count = runCount()
    const prior = await flow.resources()
    const databasePath = join(tree.path, prior.find(({ kind }) => kind === 'database')!.name!)
    expect(existsSync(databasePath)).toBe(true)
    expect(prior).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'ports', observed: 'present' })]),
    )
    expect(await flow.create()).toEqual(tree)
    expect(runCount()).toEqual(count)
    await sweep(flow.flow.id)
    const file = join(tree.path, 'state.txt')
    writeFileSync(file, 'uncommitted\n')
    const key = 'DEV-314701'
    const branch = `${key}-orch-${flow.flow.id}`
    expect((await assign(key)).rename).toContain(
      `Renamed ${tree.branch} to ${branch} in ${tree.path}`,
    )
    expect(git(tree.path, 'branch', '--show-current')).toBe(branch)
    expect(readFileSync(file, 'utf8')).toBe('uncommitted\n')
    expect(
      (await flow.resources()).filter(({ kind }) => kind === 'ports' || kind === 'database'),
    ).toEqual(prior.filter(({ kind }) => kind === 'ports' || kind === 'database'))
    const seeded = new Database(databasePath, { readonly: true })
    try {
      expect(seeded.query('SELECT value FROM proof').get()).toEqual({ value: 'seeded' })
    } finally {
      seeded.close()
    }
    git(tree.path, 'restore', 'state.txt')
    await flow.close()
    const release = await sweep(flow.flow.id)
    expect(existsSync(tree.path)).toBe(false)
    expect(release.reports).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'released' })]),
    )
    expect((await flow.resources()).map(({ observed }) => observed)).toEqual([
      'absent',
      'absent',
      'absent',
    ])
  })

  test('a branch collision refuses assignment before changing the flow or tree', async () => {
    const { store, flow, create, resources } = await open()
    const tree = await create()
    const key = 'DEV-314702'
    git(repo, 'branch', `${key}-orch-${flow.id}`)
    const change = await store.getLifecycleChange(flow.id, destination)
    const before = await resources()
    await expect(assign(key)).rejects.toThrow('already exists')
    expect(await store.getLifecycleChange(flow.id, destination)).toEqual(change)
    expect(await resources()).toEqual(before)
    expect(git(tree.path, 'branch', '--show-current')).toBe(tree.branch)
  })

  test('an interrupted assignment can release while Git still uses the flow branch', async () => {
    const { store, flow, fence, create, close } = await open()
    const tree = await create()
    await store.assignLifecycleFlow(
      { ...fence, id: flow.id, taskKey: 'DEV-314703', kind: 'fix' },
      destination,
    )
    await close()
    await sweep(flow.id)
    expect(existsSync(tree.path)).toBe(false)
    expect(git(repo, 'branch', '--list', tree.branch)).toBe('')
  })

  test('a mismatched session and invalid selectors create no run or tree', async () => {
    const flow = await open('another-holder')
    const before = runCount()
    const presentation = { writePath: () => {}, error: () => {} }
    const run = (options: { key?: string; cursor?: string }) =>
      treeCreateCommand({ cwd: repo, name: 'review', ...options }, presentation)
    await expect(run({ key: 'DEV-314704', cursor: String(flow.flow.number) })).rejects.toThrow(
      'exactly one',
    )
    await expect(run({ cursor: '2.5' })).rejects.toThrow('positive flow number')
    await expect(run({ cursor: '99999' })).rejects.toThrow('no open flow')
    await expect(flow.create()).rejects.toThrow('another-holder')
    expect(runCount()).toEqual(before)
    expect(await flow.resources()).toEqual([])
  })
})
