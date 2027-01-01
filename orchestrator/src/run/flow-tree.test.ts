import { Database } from 'bun:sqlite'
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setDefaultTimeout,
  spyOn,
  test,
} from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { resolveRequestSession, withRequestSession } from '../../../shared/request-session.ts'
import {
  addProject,
  git,
  gitRepository,
  removeGitRepository,
} from '../../test/fixtures/offline-branch-landing.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { addOpenCursorWorktree } from '../../test/fixtures/workflow.ts'
import { closeOutRun } from '../close/close-out.ts'
import { db } from '../database/db.ts'
import { treeCreateCommand, treeStartCommand } from '../hook-tree/tree-commands.ts'
import { reconcileMachineChangeTrees } from '../lifecycle/reconciler-adapter.ts'
import { treeIdentity } from '../lifecycle/tree-identity.ts'
import * as confinement from '../lifecycle/tree-service-confinement.ts'
import { stopRecordedTreeService } from '../lifecycle/tree-services.ts'
import { projectByName, resolvedWorktreeTool } from '../project/projects.ts'
import { machineId } from '../record/machine-identity.ts'
import { localLifecycleClient } from '../record/record-lifecycle-local.ts'
import * as dockerResources from '../resources/docker-resources.ts'
import * as resourceOwnership from '../resources/resource-ownership.ts'
import { closeOutSessionChangeTree } from '../session/session-change-tree-release.ts'
import { seedDefinitions } from '../workflow/flow-command-contract.fixture.ts'
import { assignFlowTask } from '../workflow/flow-task.ts'
import { changesIn } from '../worktree/worktree-remove.ts'
import { claimRunChangeTree } from './run-change-tree-claim.ts'
import { claimRunFlowWorkspace, selectRunFlowWorkspace } from './run-flow-workspace.ts'
import { createHookTree } from './run-hook-tree-provision.ts'
import { abandonRun, stopRun } from './run-stop.ts'
import { attachTaskWorktree } from './run-task-worktree-attachment.ts'

// Every case here creates real Git worktrees.
setDefaultTimeout(20_000)

const session = 'flow-review-test'
const destination = { destinationSpaceId: '' }

function asSession<T>(action: () => T, owner = session): T {
  const caller = resolveRequestSession({
    meta: { sessionId: owner },
    published: { kind: 'absent' },
  })
  if (caller.kind !== 'session') throw new Error(caller.reason)
  return withRequestSession(caller.value, action)
}

describe('flow review worktree', () => {
  let repo: string
  let projectId: string
  const project = 'flow-review-tree'

  beforeEach(() => {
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
    mock.restore()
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
      asSession(() =>
        createHookTree({ cwd: repo, name: 'review', cursor: flow.number!, base: 'HEAD' }),
      )
    const resources = async () =>
      (await store.listLifecycleResources({ changeId: flow.id }, destination)).items
    const close = (lease = fence) =>
      store.moveLifecycleFlow(
        flow.id,
        {
          ...lease,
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

  async function runWorkspace(key: string) {
    const { store, flow } = await open()
    await assign(key)
    const workspace = await asSession(() => claimRunFlowWorkspace({ cwd: repo, key, base: 'HEAD' }))
    if (workspace.kind !== 'attach' || !workspace.candidate.worktree)
      throw new Error('expected the writing run to attach to the flow')
    return { ...workspace.candidate.worktree, store, flow }
  }

  function recordBorrower(tree: { path: string; base: string; branch: string }, status: string) {
    const id = addRun({ agent: 'codex', job: 'implement', status, projectRecordId: projectId })
    db().run('UPDATE run SET cwd=?, worktree=?, base_commit=?, branch=? WHERE record_id=?', [
      tree.path,
      tree.path,
      tree.base,
      tree.branch,
      id,
    ])
    return id
  }

  test('a second writing run takes the same flow tree and its new Git tip', async () => {
    const key = 'DEV-3154'
    const tree = await runWorkspace(key)
    writeFileSync(join(tree.path, 'first.txt'), 'first run')
    git(tree.path, 'add', 'first.txt')
    git(tree.path, 'commit', '-m', 'first run')
    const tip = git(tree.path, 'rev-parse', 'HEAD')
    const second = await asSession(() => claimRunFlowWorkspace({ cwd: repo, key }))
    expect(second).toMatchObject({
      kind: 'attach',
      candidate: { branch: tree.branch, tip, worktree: { path: tree.path, base: tip } },
    })
    expect(tip).not.toBe(tree.base)
    if (second.kind !== 'attach' || !second.candidate.worktree)
      throw new Error('expected the second run to attach')
    writeFileSync(join(tree.path, 'second.txt'), 'second run')
    git(tree.path, 'add', 'second.txt')
    git(tree.path, 'commit', '-m', 'second run')
    expect(changesIn(second.candidate.worktree).files).toEqual(['second.txt'])

    const changes = await tree.store.listLifecycleChanges({ projectId, taskKey: key }, destination)
    expect(changes.items.map(({ id }) => id)).toEqual([tree.flow.id])
    expect(git(repo, 'branch', '--format=%(refname:short)', '--list', `${key}-*`)).toBe(tree.branch)
  })

  test('a dirty flow worktree refuses before touching flow resources', async () => {
    const key = 'DEV-3155'
    const tree = await runWorkspace(key)
    const resources = () =>
      tree.store.listLifecycleResources({ changeId: tree.flow.id }, destination)
    const before = await resources()
    writeFileSync(join(tree.path, 'dirty'), 'keep')
    await expect(asSession(() => selectRunFlowWorkspace({ cwd: repo, key }))).rejects.toThrow(
      'commit them or move them away',
    )
    expect(await resources()).toEqual(before)
    expect(readFileSync(join(tree.path, 'dirty'), 'utf8')).toBe('keep')
  })

  test('a live writing run in the tree refuses a second writer', async () => {
    const key = 'DEV-3158'
    const tree = await runWorkspace(key)
    const id = recordBorrower(tree, 'running')
    const row = db().query('SELECT number FROM run WHERE record_id=?').get(id) as { number: number }
    await expect(asSession(() => selectRunFlowWorkspace({ cwd: repo, key }))).rejects.toThrow(
      `run wait ${row.number}`,
    )
  })

  test('declines an explicit base, foreign lease and mismatched lock without replacing the tree', async () => {
    const key = 'DEV-3159'
    const tree = await runWorkspace(key)
    const claim = (base?: string, owner = session) =>
      asSession(() => claimRunFlowWorkspace({ cwd: repo, key, base }), owner)
    const before = await tree.store.listLifecycleResources({ changeId: tree.flow.id }, destination)
    await expect(claim('HEAD')).rejects.toThrow('leave out --base')
    await expect(claim(undefined, 'flow-other-session')).rejects.toThrow(
      `held by session ${session}`,
    )
    git(repo, 'worktree', 'unlock', tree.path)
    git(repo, 'worktree', 'lock', '--reason', 'other owner', tree.path)
    const registered = git(repo, 'worktree', 'list', '--porcelain')
    await expect(claim()).rejects.toThrow('other owner')
    expect(
      await tree.store.listLifecycleResources({ changeId: tree.flow.id }, destination),
    ).toEqual(before)
    expect(git(repo, 'worktree', 'list', '--porcelain')).toBe(registered)
    expect(git(tree.path, 'rev-parse', 'HEAD')).toBe(tree.base)
  })

  test('a landed round refuses without changing the flow or worktree', async () => {
    const key = 'DEV-3160'
    const tree = await runWorkspace(key)
    const change = () => tree.store.getLifecycleChange(tree.flow.id, destination)
    const { epoch } = await change()
    await tree.store.writeLifecycleAttempt(
      tree.flow.id,
      {
        session,
        epoch,
        stage: 'land',
        attempt: 1,
        status: 'done',
      },
      destination,
    )
    const before = await change()
    const registered = git(repo, 'worktree', 'list', '--porcelain')
    await expect(asSession(() => claimRunFlowWorkspace({ cwd: repo, key }))).rejects.toThrow(
      'workflow back <step> --reason',
    )
    expect(await change()).toEqual(before)
    expect(git(repo, 'worktree', 'list', '--porcelain')).toBe(registered)
    expect(git(tree.path, 'rev-parse', 'HEAD')).toBe(tree.base)
  })

  test.each(['terminal', 'operator-removal'] as const)(
    'a borrowed tree and its commits survive %s',
    async (intent) => {
      const tree = await runWorkspace(intent === 'terminal' ? 'DEV-3156' : 'DEV-3157')
      git(tree.path, 'commit', '--allow-empty', '-m', 'borrower commit')
      const tip = git(tree.path, 'rev-parse', 'HEAD')
      const id = recordBorrower(tree, 'ok')
      const result = await closeOutRun(id, {
        intent,
        discardRun: intent === 'operator-removal',
        releaseChangeTree: async () => {
          throw new Error('close-out must not release the flow tree')
        },
      })
      expect(result).toMatchObject({ outcome: 'forgotten' })
      expect(result.detail).toContain(`flow ${tree.flow.number} keeps its worktree`)
      if (intent === 'operator-removal') expect(result.detail).toContain('1 commits')
      expect(db().query('SELECT worktree FROM run WHERE record_id=?').get(id)).toEqual({
        worktree: null,
      })
      expect(git(tree.path, 'rev-parse', 'HEAD')).toBe(tip)
      expect(git(repo, 'rev-parse', tree.branch)).toBe(tip)
    },
  )

  test('a resumed turn counts only the work since its run took the flow tree', async () => {
    const tree = await runWorkspace('DEV-3161')
    git(tree.path, 'commit', '--allow-empty', '-m', 'flow work before the run')
    writeFileSync(join(tree.path, 'before.txt'), 'flow')
    git(tree.path, 'add', 'before.txt')
    git(tree.path, 'commit', '-m', 'flow file before the run')
    const base = git(tree.path, 'rev-parse', 'HEAD')
    const { path, branch } = tree
    writeFileSync(join(path, 'run.txt'), 'run')
    expect(changesIn({ path, branch, base, repoRoot: repo }).files).toEqual(['run.txt'])
  })

  test('the locked attach refuses files and writers that arrived after selection', async () => {
    const key = 'DEV-3162'
    await runWorkspace(key)
    const selected = await asSession(() => selectRunFlowWorkspace({ cwd: repo, key }))
    if (selected.kind !== 'attach' || !selected.candidate.worktree) throw new Error('not ready')
    const { candidate } = selected
    const tree = selected.candidate.worktree
    const id = addRun({ agent: 'codex', job: 'implement', projectRecordId: projectId })
    const record = mock(() => {})
    const attach = () =>
      attachTaskWorktree(id, tree, { ...candidate, worktree: tree }, true, record)
    const file = join(tree.path, 'arrived.txt')
    writeFileSync(file, 'session work')
    expect(attach).toThrow('arrived.txt')
    git(tree.path, 'clean', '-f', 'arrived.txt')
    recordBorrower(tree, 'running')
    expect(attach).toThrow('run wait')
    expect(record).not.toHaveBeenCalled()
  })

  test.each(['stop', 'abandon'] as const)(
    'a forced %s leaves the flow its worktree and says so',
    async (action) => {
      spyOn(resourceOwnership, 'teardownTerminalRunResources').mockReturnValue({
        complete: true,
        errors: [],
        removed: 0,
        skipped: false,
        outcome: 'nothing',
        reason: null,
      })
      spyOn(dockerResources, 'resourcesForRuns').mockReturnValue({
        ascertainable: true,
        resources: [],
      })
      const tree = await runWorkspace(action === 'stop' ? 'DEV-3163' : 'DEV-3164')
      const id = recordBorrower(tree, action === 'stop' ? 'running' : 'asking')
      db().run('UPDATE run SET session_id=? WHERE record_id=?', [session, id])
      const lines: string[] = []
      const log = (...values: unknown[]) => lines.push(values.join(' '))
      const presentation = { log, error: log, setExitCode() {}, keptBranchLine: String }
      const options = { force: true, auditReason: null, presentation }
      const helpers = {
        lifecycleCheckpoint() {},
        planRunProcessTermination: () => ({ outcome: 'no-pid' as const }),
        terminateRunProcesses: () => ({ outcome: 'no-pid' as const }),
        checkSharedGitConfig: () => null,
      }
      await asSession(() =>
        action === 'stop' ? stopRun(id, options, helpers) : abandonRun(id, options, helpers),
      )
      expect(lines.join('\n')).toContain(`flow ${tree.flow.number} keeps its worktree`)
      expect(existsSync(tree.path)).toBe(true)
      expect(db().query('SELECT worktree FROM run WHERE record_id=?').get(id)).toEqual({
        worktree: null,
      })
    },
  )

  const sweep = (id: string, owner = session) =>
    asSession(
      () => reconcileMachineChangeTrees({ selector: id, readTreeHolders: async () => () => [] }),
      owner,
    )

  const assign = (key: string) =>
    asSession(() =>
      assignFlowTask({
        project,
        key,
        session,
        database: db(),
        kind: 'fix',
        lookup: async () => ({ key, project, record_id: newRecordId(), status_category: 'open' }),
      }),
    )

  function runCount() {
    return db().query('SELECT COUNT(*) AS count FROM run WHERE project_record_id=?').get(projectId)
  }

  function addReviewService() {
    // These cases prove ownership and release; CI hosts have no sandbox packages.
    spyOn(confinement, 'createTreeServiceConfinement').mockImplementation(({ logDirectory }) => {
      mkdirSync(logDirectory, { recursive: true })
      return { closedNetwork: false, launch: async (argv) => argv }
    })
    const recipePath = `${PLATFORM_SLUG}.jsonc`
    const document = JSON.parse(readFileSync(join(repo, recipePath), 'utf8'))
    delete document.worktree.create
    document.worktree.stack = 'bun'
    document.worktree.phases = {
      prepare: { install: [] },
      start: {
        services: [
          {
            name: 'web',
            run: { command: 'bun', args: ['--no-env-file', 'serve.ts', '{ports.web}'] },
            ports: ['web'],
            ready: { tcp: 'web' },
          },
        ],
      },
    }
    writeFileSync(join(repo, recipePath), JSON.stringify(document))
    writeFileSync(
      join(repo, 'serve.ts'),
      "Bun.serve({ hostname: '127.0.0.1', port: Number(process.argv[2]), fetch: () => new Response('ready') })\n",
    )
    git(repo, 'add', recipePath, 'serve.ts')
    git(repo, 'commit', '-m', 'declare review service')
    git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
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

  async function createFromCommand(cursor: number) {
    const paths: string[] = []
    const notices: string[] = []
    await asSession(() =>
      treeCreateCommand(
        { cwd: repo, name: 'review', cursor: String(cursor), base: 'HEAD' },
        { writePath: (path) => paths.push(path), error: (line) => notices.push(line) },
      ),
    )
    return { paths, notices }
  }

  test('tree create reports no declared services separately from its path', async () => {
    const { flow, create } = await open()
    const tree = await create()
    expect(await createFromCommand(flow.number!)).toEqual({
      paths: [tree.path],
      notices: [`flow ${flow.number}: project ${project} declares no services`],
    })
  })

  test('tree create refuses when the existing flow tree has no recipe snapshot', async () => {
    const { flow, create } = await open()
    const tree = await create()
    db().run('UPDATE run SET recipe_snapshot=NULL WHERE worktree=?', [tree.path])
    await expect(createFromCommand(flow.number!)).rejects.toThrow('tree.service-recipe-missing')
  })

  test('tree start renews the owner, refuses a live foreign lease, and takes an expired lease', async () => {
    addReviewService()
    const { store, flow, create, close, resources } = await open()
    const other = 'second-session'
    const current = () => store.getLifecycleChange(flow.id, destination)
    const expireAt = (at: string) =>
      db().run('UPDATE lifecycle_change SET lease_until=? WHERE id=?', [at, flow.id])
    try {
      const tree = await create()
      const displayed: string[] = []
      const start = (caller: string) =>
        asSession(
          () => treeStartCommand(tree.path, undefined, { log: (line) => displayed.push(line) }),
          caller,
        )
      expireAt(new Date(Date.now() + 30_000).toISOString())
      const nearExpiry = await current()
      await start(session)
      const renewed = await current()
      expect(renewed.ownerSession).toBe(session)
      expect(Date.parse(renewed.leaseUntil!)).toBeGreaterThan(Date.parse(nearExpiry.leaseUntil!))
      expect(displayed).toEqual([`flow ${flow.number} web: already running`])
      const before = await resources()
      const service = before.find(({ kind }) => kind === 'service')!
      expect(await stopRecordedTreeService(service)).toEqual({ ok: true })
      displayed.length = 0
      await expect(start(other)).rejects.toThrow(
        `flow ${flow.number} is held by session ${session}`,
      )
      expect(await current()).toEqual(renewed)
      expect(await resources()).toEqual(before)
      expect(displayed).toEqual([])
      expireAt('2000-01-01T00:00:00.000Z')
      await start(other)
      expect(await current()).toMatchObject({ ownerSession: other, epoch: renewed.epoch + 1 })
      expect(displayed).toEqual([`flow ${flow.number} web: started`])
    } finally {
      const owner = (await current()).ownerSession ?? session
      const lease = await store.takeLifecycleLease(
        flow.id,
        { session: owner, machine: machineId(), ttlSeconds: 900 },
        destination,
      )
      await close({ session: owner, epoch: lease.epoch })
      await sweep(flow.id, owner)
    }
  })

  test('flow services start once and stay up through assignment until release', async () => {
    addReviewService()
    const flow = await open()
    try {
      const created = await createFromCommand(flow.flow.number!)
      expect(created.notices).toEqual([`flow ${flow.flow.number} services: web (started)`])
      const tree = await flow.create()
      expect(created.paths).toEqual([tree.path])
      const service = () =>
        flow.resources().then((rows) => rows.find(({ kind }) => kind === 'service'))
      const started = await service()
      expect(started).toMatchObject({ name: 'web', observed: 'present' })
      const owner = db()
        .query<{ record_id: string }, [string]>(
          'SELECT record_id FROM run WHERE worktree=? AND project_record_id IS NOT NULL',
        )
        .get(tree.path)!
      expect(await asSession(() => closeOutSessionChangeTree(owner.record_id))).toMatchObject({
        outcome: 'held',
      })
      await sweep(flow.flow.id)
      expect(await flow.create()).toEqual(tree)
      const displayed: string[] = []
      await asSession(() =>
        treeStartCommand(tree.path, undefined, { log: (line) => displayed.push(line) }),
      )
      expect(displayed).toEqual([`flow ${flow.flow.number} web: already running`])
      await assign('DEV-314707')
      displayed.length = 0
      await asSession(() =>
        treeStartCommand(tree.path, undefined, { log: (line) => displayed.push(line) }),
      )
      expect(displayed).toEqual([`flow ${flow.flow.number} web: already running`])
      expect(await service()).toEqual(started)
      const ports = (await flow.resources()).find(({ kind }) => kind === 'ports')!.undo as {
        start: number
      }
      const response = await fetch(`http://127.0.0.1:${ports.start}`, {
        signal: AbortSignal.timeout(2000),
      })
      expect(await response.text()).toBe('ready')
    } finally {
      await flow.close()
      await sweep(flow.flow.id)
    }
    expect((await flow.resources()).find(({ kind }) => kind === 'service')?.observed).toBe('absent')
  })

  test('a repeat finishes provisioning a flow tree left by an interrupted setup', async () => {
    const { store, flow, fence, create, resources } = await open()
    const identity = treeIdentity(flow, { path: repo })
    git(repo, 'worktree', 'add', '-b', identity.branch, identity.path)
    git(repo, 'worktree', 'lock', '--reason', identity.lockReason, identity.path)
    const file = join(identity.path, 'state.txt')
    writeFileSync(file, 'kept during recovery\n')
    const original = await store.writeLifecycleResourceIntent(
      flow.id,
      {
        ...fence,
        kind: 'tree',
        branch: identity.branch,
        path: identity.path,
        machine: machineId(),
        desired: 'present',
        observed: 'unknown',
      },
      destination,
    )
    await store.writeLifecycleAttempt(
      flow.id,
      {
        ...fence,
        stage: 'provision',
        attempt: 1,
        status: 'running',
        idempotencyKey: addRun({ agent: 'fixture', job: 'hook-tree', status: 'stopped' }),
        outputs: { treeMode: 'setup' },
      },
      destination,
    )
    expect(await create()).toEqual({
      path: identity.path,
      branch: identity.branch,
      changeId: flow.id,
    })
    expect(readFileSync(file, 'utf8')).toBe('kept during recovery\n')
    const rows = await resources()
    expect(rows.find(({ kind }) => kind === 'tree')).toMatchObject({
      id: original.id,
      observed: 'present',
    })
    expect(rows.find(({ kind }) => kind === 'ports')).toMatchObject({ observed: 'present' })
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

  test('adopting a flow tree finishes a rename interrupted after assignment', async () => {
    const { store, flow, fence, create, resources } = await open()
    const tree = await create()
    const key = 'DEV-314705'
    await store.assignLifecycleFlow(
      { ...fence, id: flow.id, taskKey: key, kind: 'fix' },
      destination,
    )
    const record = projectByName(project)!
    const runId = addRun({ agent: 'fixture', job: 'hook-tree', status: 'running' })
    installRecordApiClient({ ...createMemoryRecordApiClient(), ...store })
    try {
      const claim = await asSession(() =>
        claimRunChangeTree({
          destination,
          project: record,
          launchKey: key,
          callerCwd: repo,
          repoRoot: repo,
          tool: resolvedWorktreeTool(record),
          existingBranch: true,
          branchOwnerCandidate: tree.branch,
          seed: undefined,
          runId,
          conversationRootId: runId,
          runProjectId: projectId,
          prepareBranch: () => {},
          record: () => {},
          recordRecipeResource: () => {
            throw new Error('adoption must not provision resources')
          },
          claimRecipePort: () => {
            throw new Error('adoption must not allocate ports')
          },
        }),
      )
      await claim.clearClaim()
      const branch = `${key}-orch-${flow.id}`
      expect(claim.worktree).toMatchObject({ path: tree.path, branch })
      expect(git(tree.path, 'branch', '--show-current')).toBe(branch)
      expect((await resources()).find(({ kind }) => kind === 'tree')?.branch).toBe(branch)
    } finally {
      installRecordApiClient(null)
    }
  })

  test('bare assignment retry finishes records when Git already has the new branch', async () => {
    const { store, flow, fence, create, resources } = await open()
    const tree = await create()
    const key = 'DEV-314706'
    const branch = `${key}-orch-${flow.id}`
    await store.assignLifecycleFlow(
      { ...fence, id: flow.id, taskKey: key, kind: 'fix' },
      destination,
    )
    git(tree.path, 'branch', '-m', tree.branch, branch)
    expect(await assign(key)).toMatchObject({
      alreadyAssigned: true,
      rename: expect.stringContaining(branch),
    })
    expect((await resources()).find(({ kind }) => kind === 'tree')?.branch).toBe(branch)
    expect(
      db()
        .query(
          "SELECT allocation_key FROM resource_claim WHERE kind='branch' AND project_record_id=?",
        )
        .get(projectId),
    ).toEqual({ allocation_key: `refs/heads/${branch}` })
  })

  test('assignment leaves a remote machine to rename its own worktree', async () => {
    const { store, flow, fence, create, resources } = await open()
    const identity = treeIdentity(flow, { path: '/remote/checkout' })
    const remote = await store.writeLifecycleResourceIntent(
      flow.id,
      {
        ...fence,
        machine: 'remote-review-host',
        kind: 'tree',
        path: identity.path,
        branch: identity.branch,
        desired: 'present',
        observed: 'unknown',
      },
      destination,
    )
    const count = runCount()
    await expect(create()).rejects.toThrow('has its worktree on remote-review-host')
    expect(runCount()).toEqual(count)
    expect((await assign('DEV-314709')).rename).toContain('Machine remote-review-host will rename')
    expect(await resources()).toEqual([remote])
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

  test('a recipe step using the task key refuses before creating resources', async () => {
    const flow = await open()
    const recipePath = `${PLATFORM_SLUG}.jsonc`
    writeFileSync(
      join(repo, recipePath),
      JSON.stringify({
        worktree: {
          create: [{ name: 'configure review', run: { command: 'echo', args: ['{key}'] } }],
        },
      }),
    )
    git(repo, 'add', recipePath)
    git(repo, 'commit', '-m', 'declare key-dependent setup')
    git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    const count = runCount()
    const refs = git(repo, 'branch', '--list')
    await expect(flow.create()).rejects.toThrow(
      `recipe step create configure review uses the task key; run ${PLATFORM_SLUG} workflow task <KEY>`,
    )
    expect(await flow.resources()).toEqual([])
    expect(runCount()).toEqual(count)
    expect(git(repo, 'branch', '--list')).toBe(refs)
  })

  test('a keyed flow provisions and reuses a distinct tree for its next round', async () => {
    const flow = await open()
    const assigned = await assign('DEV-315302')
    expect(assigned.cursor).toBe(flow.flow.number!)
    const tree = await flow.create()
    expect(tree).toMatchObject({
      changeId: flow.flow.id,
      branch: `DEV-315302-orch-${flow.flow.id}`,
    })
    expect(await flow.create()).toEqual(tree)

    await flow.store.writeLifecycleAttempt(
      flow.flow.id,
      { ...flow.fence, stage: 'land', attempt: 1, status: 'done' },
      destination,
    )
    await asSession(() =>
      reconcileMachineChangeTrees({
        selector: flow.flow.id,
        readTreeHolders: async () => (path) =>
          path === tree.path
            ? [
                {
                  kind: 'cursor-names-tree',
                  flow: true,
                  cursorId: String(flow.flow.number),
                  workflow: 'review',
                  reference: ` --cursor ${flow.flow.number}`,
                },
              ]
            : [],
      }),
    )
    expect(existsSync(tree.path)).toBeFalse()
    expect(git(repo, 'branch', '--list', tree.branch)).toBe('')
    expect((await flow.store.getLifecycleChange(flow.flow.id, destination)).outcome).toBeNull()

    const active = (await flow.store.moveLifecycleFlow(flow.flow.id, flow.fence, destination))
      .attempt!
    const next = await flow.store.moveLifecycleFlow(
      flow.flow.id,
      {
        ...flow.fence,
        expect: { attemptId: active.id, updatedAt: active.updatedAt },
        close: { attemptId: active.id, status: 'failed', outputs: [], endedAt: active.updatedAt },
        open: { stage: 'implement', step: 'first', idempotencyKey: 'round-2-first' },
        round: { id: newRecordId() },
      },
      destination,
    )
    const nextTree = await flow.create()
    expect(nextTree.changeId).toBe(next.change.id)
    expect(nextTree.branch).toBe(`DEV-315302-orch-${next.change.id}`)
    expect(nextTree.path).not.toBe(tree.path)
    expect(await flow.create()).toEqual(nextTree)
  })

  test('a mismatched session and invalid selectors create no run or tree', async () => {
    const flow = await open('another-holder')
    const before = runCount()
    const presentation = { writePath: () => {}, error: () => {} }
    const run = (options: { key?: string; cursor?: string }) =>
      asSession(() => treeCreateCommand({ cwd: repo, name: 'review', ...options }, presentation))
    await expect(run({ key: 'DEV-314704', cursor: String(flow.flow.number) })).rejects.toThrow(
      'exactly one',
    )
    await expect(run({ cursor: '2.5' })).rejects.toThrow('positive flow number')
    await expect(run({ cursor: '99999' })).rejects.toThrow('no open flow')
    await expect(flow.create()).rejects.toThrow('another-holder')
    await flow.store.assignLifecycleFlow(
      { ...flow.fence, id: flow.flow.id, taskKey: 'DEV-314708', kind: 'fix' },
      destination,
    )
    const oldCursor = addOpenCursorWorktree(db(), { project, worktree: repo })
    const legacyNumber = 3147
    db().run(
      'UPDATE workflow_cursor SET project_record_id=?,number=? WHERE project=? AND number=?',
      [projectId, legacyNumber, project, oldCursor],
    )
    await expect(run({ cursor: String(legacyNumber) })).rejects.toThrow('--key <KEY>')
    expect(runCount()).toEqual(before)
    expect(await flow.resources()).toEqual([])
  })
})
