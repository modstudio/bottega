import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  LifecycleAttemptRecord,
  LifecycleChangeRecord,
  LifecycleClaimRecord,
  LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import { newRecordId } from '../../../shared/record-id.ts'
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
import { db, nowIso } from '../database/db.ts'
import { treeIdentity } from '../lifecycle/tree-identity.ts'
import { upsertProject } from '../project/projects.ts'
import * as recipeLoader from '../recipe/recipe-loader.ts'
import { PORT_BLOCK_SIZE } from '../recipe/recipe-schema.ts'
import type { RecordApiClient } from '../record/record-api-client.ts'
import * as processInventory from '../resources/process-inventory.ts'
import { recordCreatedWorktreeClaims } from '../resources/resource-claims.ts'
import {
  absentClaimedHookTreeDecision,
  createHookTree,
  createReleaseTree,
  hookTreeSeedRequest,
  removeHookTree,
  removeHookTreeResult,
} from './tree.ts'
import { treeCreateCommand } from './tree-commands.ts'

test('hook-tree seed request carries the command-line seed', () => {
  expect(
    hookTreeSeedRequest({
      requested: 'full',
      project: null,
      tool: null,
      baseRef: 'main',
    }),
  ).toMatchObject({ requested: 'full', baseRef: 'main' })
})

test('tree remove directs an ordinary run through close-out', async () => {
  const id = addRun({ agent: 'codex', job: 'implement', status: 'ok' })
  const path = `/no-such-ordinary-tree-${id}`
  db().query('UPDATE run SET worktree=?, cwd=? WHERE record_id=?').run(path, path, id)

  await expect(removeHookTree(path)).rejects.toThrow(`${PLATFORM_SLUG} run close-out ${id}`)
})

test('tree remove answers a cursor-named terminal run tree with the cursor remedy, not close-out', async () => {
  const id = addRun({ agent: 'codex', job: 'implement', status: 'ok' })
  const path = mkdtempSync(join(tmpdir(), 'hook-tree-named-'))
  try {
    db().query('UPDATE run SET worktree=?, cwd=? WHERE record_id=?').run(path, path, id)
    const cursor = addOpenCursorWorktree(db(), { project: 'segnavia', worktree: path })

    const refusal = await removeHookTree(path)
      .then(() => '')
      .catch((error) => String(error))

    expect(refusal).toContain(`ship-task workflow cursor ${cursor} names this tree; run ${id} owns`)
    expect(refusal).toContain(
      `${PLATFORM_SLUG} workflow next --cursor ${cursor} --project segnavia`,
    )
    expect(refusal).not.toContain('run close-out')
  } finally {
    rmSync(path, { recursive: true, force: true })
  }
})

test('tree remove gives an unrecorded project path a git removal command', async () => {
  const main = '/projects/hook-tree-removal'
  const path = `${main}/.claude/worktrees/unrecorded-tree`
  upsertProject({ recordId: newRecordId(), name: 'hook-tree-removal', path: main, settings: {} })

  await expect(removeHookTree(path)).rejects.toThrow(`git -C ${main} worktree remove ${path}`)
})

test('an absent path is absent only when a historical worktree claim names it', () => {
  expect(
    absentClaimedHookTreeDecision({ pathExists: false, hasHistoricalWorktreeClaim: true }),
  ).toBe('absent')
  expect(
    absentClaimedHookTreeDecision({ pathExists: true, hasHistoricalWorktreeClaim: true }),
  ).toBe('refuse')
  expect(
    absentClaimedHookTreeDecision({ pathExists: false, hasHistoricalWorktreeClaim: false }),
  ).toBe('refuse')
})

test('a repeated removal reports an absent tree from its released claim', async () => {
  const id = addRun({ agent: '(hook)', job: 'hook-tree', status: 'ok' })
  const path = `/no-such-released-hook-tree-${id}`
  db()
    .query(
      `INSERT INTO resource_claim
       (record_id,root_run_record_id,run_record_id,kind,allocation_key,state,claimed_at,settled_at)
       VALUES (?,?,?,'worktree',?,'released',?,?)`,
    )
    .run(newRecordId(), id, id, path, nowIso(), nowIso())

  expect(await removeHookTreeResult(path, 'operator-removal')).toEqual({ outcome: 'absent' })
})

function claimTwice(
  path: string,
  statuses: [string, string],
  jobs: [string, string] = ['hook-tree', 'landing-tree'],
): string[] {
  return jobs.map((job, index) => {
    const id = addRun({ agent: '(hook)', job, status: statuses[index] })
    db().query('UPDATE run SET worktree=?, cwd=? WHERE record_id=?').run(path, path, id)
    recordCreatedWorktreeClaims(db(), {
      rootRunId: id,
      runId: id,
      projectId: null,
      owned: true,
      path,
      head: 'abc',
      mintedBranch: null,
      label: id,
      claimedAt: nowIso(),
    })
    return id
  })
}

test('removing a tree claimed by two terminal lifecycle runs releases it once and answers a retry the same', async () => {
  const path = `/no-such-shared-lifecycle-tree-${newRecordId()}`
  claimTwice(path, ['ok', 'ok'])

  const first = await removeHookTreeResult(path, 'operator-removal')
  const retry = await removeHookTreeResult(path, 'operator-removal')

  expect(first.outcome).not.toBe('failed')
  expect(retry.outcome).toBe(first.outcome)
  const left = db().query('SELECT COUNT(*) n FROM run WHERE worktree=?').get(path) as { n: number }
  expect(left.n).toBe(0)
})

test('removing a tree claimed by a live and a terminal lifecycle run is held naming the live run', async () => {
  const path = `/no-such-live-shared-lifecycle-tree-${newRecordId()}`
  const [terminal, live] = claimTwice(path, ['ok', 'running'])

  const result = await removeHookTreeResult(path, 'operator-removal')

  expect(result.outcome).toBe('kept')
  if (result.outcome === 'kept') expect(result.reason).toContain(live!)
  const left = db().query('SELECT COUNT(*) n FROM run WHERE worktree=?').get(path) as { n: number }
  expect(left.n).toBe(2)
  expect(terminal).not.toBe(live)
})

test('removing a tree claimed by an ordinary and a lifecycle run is owned by the lifecycle run and clears both', async () => {
  const path = `/no-such-mixed-shared-tree-${newRecordId()}`
  const [ordinary, lifecycle] = claimTwice(path, ['ok', 'ok'], ['implement', 'hook-tree'])

  const first = await removeHookTreeResult(path, 'operator-removal')
  const retry = await removeHookTreeResult(path, 'operator-removal')

  expect(first.outcome).not.toBe('failed')
  expect(retry.outcome).toBe(first.outcome)
  const left = db().query('SELECT COUNT(*) n FROM run WHERE worktree=?').get(path) as { n: number }
  expect(left.n).toBe(0)
  const outcome = (id?: string) =>
    (
      db().query('SELECT close_out_outcome o FROM run WHERE record_id=?').get(id!) as {
        o: string | null
      }
    ).o
  expect(outcome(lifecycle)).not.toBeNull()
  expect(outcome(ordinary)).toBeNull()
})

describe('tree create through a change', () => {
  const key = 'DEV-3079'
  const branchTemplate = '{key}-orch-{id}'
  const setupError = 'fixture could not finish provisioning'
  let repo: string
  let projectId: string
  let base: string
  let priorSession: string | undefined
  let record: ReturnType<typeof hookTreeRecordFixture>

  const recipePath = `${PLATFORM_SLUG}.jsonc`
  const recipe = { hookBranch: 'hook/{name}', allocate: { ports: ['web', 'api'] }, create: [] }
  let template: string
  let loadBase: ReturnType<typeof spyOn<typeof recipeLoader, 'loadRecipeAtBase'>>

  beforeAll(() => {
    template = gitRepository('hook-change-template')
    writeFileSync(join(template, recipePath), JSON.stringify({ worktree: recipe }))
    git(template, 'add', recipePath)
    git(template, 'commit', '-m', 'tracked recipe')
    base = git(template, 'rev-parse', 'HEAD')
    git(template, 'update-ref', 'refs/remotes/origin/main', base)
  })

  afterAll(() => removeGitRepository(template))

  beforeEach(() => {
    priorSession = process.env.CLAUDE_CODE_SESSION_ID
    process.env.CLAUDE_CODE_SESSION_ID = 'hook-change-test'
    repo = mkdtempSync(join(tmpdir(), 'hook-change-'))
    cpSync(template, repo, { recursive: true })
    projectId = addProject(`hook-change-${newRecordId()}`, repo)
    // The base recipe is fixed for this fixture. Provision and undo still use the checked-out recipe.
    loadBase = spyOn(recipeLoader, 'loadRecipeAtBase').mockReturnValue({
      base,
      recipe,
      declaredBaseRef: null,
      snapshot: { source: { path: recipePath, commit: base }, recipe },
    })
    db()
      .query('UPDATE project SET settings=? WHERE record_id=?')
      .run(
        JSON.stringify({
          trunk: 'main',
          space: 'space-a',
          worktree: { branch: branchTemplate, recipePath },
        }),
        projectId,
      )
    record = hookTreeRecordFixture()
    installRecordApiClient(record.client)
  })

  afterEach(() => {
    loadBase.mockRestore()
    installRecordApiClient(null)
    if (priorSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID
    else process.env.CLAUDE_CODE_SESSION_ID = priorSession
    removeGitRepository(repo)
  })

  const create = () => createHookTree({ cwd: repo, name: 'operator-label', key, base })

  function runRows() {
    return db()
      .query(
        `SELECT record_id,prompt_head,worktree,branch,minted_branch,base_commit,worktree_source,
                status,error,provisioning_ms,provisioning_outcome
         FROM run WHERE project_record_id=? AND job='hook-tree' ORDER BY number`,
      )
      .all(projectId)
  }

  test('a keyed tree has change identity and measured provisioning', async () => {
    const path = await create()
    const change = record.changes[0]
    expect(change).toMatchObject({ projectId, taskKey: key })
    const identity = treeIdentity(change!, { path: repo, branchTemplate })
    expect(path).toBe(identity.path)
    expect(record.trees.get(change!.id)).toMatchObject({
      path,
      branch: identity.branch,
      observed: 'present',
    })
    expect(runRows()).toEqual([
      expect.objectContaining({
        prompt_head: 'operator-label',
        worktree: path,
        branch: identity.branch,
        minted_branch: identity.branch,
        base_commit: base,
        worktree_source: 'recipe',
        status: 'ok',
        provisioning_ms: expect.any(Number),
        provisioning_outcome: 'ok',
      }),
    ])
  })

  test('a missing key refuses before recording or making a tree', async () => {
    const refs = git(repo, 'for-each-ref', 'refs/heads')
    const worktrees = git(repo, 'worktree', 'list', '--porcelain')
    const refusal = await Promise.resolve()
      .then(() =>
        treeCreateCommand(
          { cwd: repo, name: 'keyless', base },
          { writePath: () => {}, error: () => {} },
        ),
      )
      .then(
        () => null,
        (error: Error) => error.message,
      )
    expect({
      refusal,
      runs: runRows(),
      changes: record.changes,
      refs: git(repo, 'for-each-ref', 'refs/heads'),
      worktrees: git(repo, 'worktree', 'list', '--porcelain'),
      treeDirectory: existsSync(join(repo, '.claude', 'worktrees')),
    }).toEqual({
      refusal: expect.stringContaining(`${PLATFORM_SLUG} tree create --name <text> --key <KEY>`),
      runs: [],
      changes: [],
      refs,
      worktrees,
      treeDirectory: false,
    })
  })

  test('a release tree needs no key, makes no change, and is removed', async () => {
    const path = createReleaseTree({ cwd: repo, name: 'release-label', base })
    expect(git(path, 'rev-parse', 'HEAD')).toBe(base)
    expect(record.changes).toEqual([])
    expect(runRows()).toEqual([
      expect.objectContaining({ worktree: path, branch: 'hook/release-label', status: 'ok' }),
    ])
    await expect(removeHookTreeResult(path, 'operator-removal')).resolves.toMatchObject({
      outcome: 'released',
    })
    expect(existsSync(path)).toBeFalse()
  })

  test('a missing session refuses before recording or making a tree', async () => {
    process.env.CLAUDE_CODE_SESSION_ID = 'operator:reserved'
    const refs = git(repo, 'for-each-ref', 'refs/heads')
    await expect(create()).rejects.toThrow('run the command from an agent session')
    expect(runRows()).toEqual([])
    expect(record.changes).toEqual([])
    expect(git(repo, 'for-each-ref', 'refs/heads')).toBe(refs)
    expect(existsSync(join(repo, '.claude', 'worktrees'))).toBeFalse()
  })

  test('failed provisioning removes the tree, settles its claim, and allows a retry', async () => {
    record.failNextCompletion(setupError)
    const refs = git(repo, 'for-each-ref', 'refs/heads')
    await expect(Promise.resolve().then(create)).rejects.toThrow(setupError)
    const change = record.changes[0]!
    const identity = treeIdentity(change, { path: repo, branchTemplate })
    expect(existsSync(identity.path)).toBeFalse()
    expect(git(repo, 'for-each-ref', 'refs/heads')).toBe(refs)
    expect(record.trees.get(change.id)).toMatchObject({ observed: 'absent', desired: 'released' })
    expect(record.attempts).toContainEqual(
      expect.objectContaining({ status: 'failed', error: setupError }),
    )
    expect(record.openClaims()).toEqual([])
    expect(runRows()).toEqual([
      expect.objectContaining({
        status: 'failed',
        error: setupError,
        provisioning_outcome: 'failed',
      }),
    ])

    const retried = await create()
    expect(existsSync(retried)).toBeTrue()
    expect(runRows().at(-1)).toMatchObject({ status: 'ok', worktree: retried })
  })

  test('tree create reserves a port block and tree remove releases it with the tree and empty branch', async () => {
    const path = await create()
    const change = record.changes[0]
    const run = runRows()[0] as { record_id: string }
    expect(record.openClaims()).toEqual([
      expect.objectContaining({ holderKind: 'attempt', holderId: run.record_id }),
    ])

    expect(
      db()
        .query(
          "SELECT allocation_key, identity FROM resource_claim WHERE run_record_id=? AND kind='port' AND state='claimed'",
        )
        .all(run.record_id),
    ).toEqual([
      {
        allocation_key: expect.stringMatching(/^ports:\d+$/),
        identity: JSON.stringify({ runId: run.record_id, projectId, size: PORT_BLOCK_SIZE }),
      },
    ])

    const processes = spyOn(processInventory, 'processWorkingDirectories').mockReturnValue({
      values: new Map(),
      error: null,
    })
    const processTable = spyOn(processInventory, 'processTableSnapshot').mockReturnValue({
      facts: [],
      error: null,
    })
    try {
      await expect(removeHookTreeResult(path, 'operator-removal')).resolves.toMatchObject({
        outcome: 'absent',
      })
    } finally {
      processTable.mockRestore()
      processes.mockRestore()
    }
    expect(existsSync(path)).toBeFalse()
    expect(git(repo, 'for-each-ref', '--format=%(refname)', 'refs/heads')).toBe('refs/heads/main')
    expect(record.trees.get(change!.id)).toMatchObject({ observed: 'absent', desired: 'released' })
    expect(record.openClaims()).toEqual([])
    expect(runRows()[0]).toMatchObject({ worktree: null })
    expect(
      db()
        .query(
          "SELECT allocation_key FROM resource_claim WHERE run_record_id=? AND state='claimed'",
        )
        .all(run.record_id),
    ).toEqual([])
  })
})

function hookTreeRecordFixture() {
  const changes: LifecycleChangeRecord[] = []
  const trees = new Map<string, LifecycleResourceRecord>()
  const children = new Map<string, LifecycleResourceRecord>()
  const attempts: LifecycleAttemptRecord[] = []
  const claims = new Map<string, LifecycleClaimRecord>()
  const stamp = { createdAt: nowIso(), updatedAt: nowIso() }
  let completionError: string | undefined
  const client: RecordApiClient = {
    ...createMemoryRecordApiClient(),
    whoami: async () => ({
      user: { id: 'user-a' },
      activeSpaceId: 'space-a',
      personalSpaceId: 'space-a',
      memberships: [{ space_id: 'space-a', slug: 'space-a', role: 'owner', permission: 'write' }],
    }),
    listLifecycleChanges: async ({ projectId, taskKey }) => ({
      items: changes.filter(
        (row) => row.projectId === projectId && (!taskKey || row.taskKey === taskKey),
      ),
      nextCursor: null,
    }),
    openLifecycleChange: async ({ projectId, taskKey, mode }) => {
      const change = {
        ...stamp,
        id: newRecordId(),
        projectId,
        taskKey,
        mode,
        attempt: changes.length + 1,
        currentStage: null,
        outcome: null,
        ownerSession: null,
        ownerMachine: null,
        leaseUntil: null,
        epoch: 1,
      }
      changes.push(change)
      return change
    },
    getLifecycleChange: async (id) => changes.find((change) => change.id === id)!,
    takeLifecycleLease: async (id, { session, machine }) => {
      const change = changes.find((row) => row.id === id)!
      const leaseUntil = new Date(Date.now() + 60_000).toISOString()
      Object.assign(change, { ownerSession: session, ownerMachine: machine, leaseUntil })
      return { epoch: change.epoch, leaseUntil }
    },
    renewLifecycleLease: async () => ({ leaseUntil: new Date(Date.now() + 60_000).toISOString() }),
    listLifecycleResources: async ({ changeId }) => ({
      items: [...trees.values(), ...children.values()].filter((tree) => tree.changeId === changeId),
      nextCursor: null,
    }),
    listLifecycleAttempts: async ({ changeId }) => ({
      items: attempts.filter((row) => row.changeId === changeId),
      nextCursor: null,
    }),
    writeLifecycleAttempt: async (changeId, input) => {
      if (input.status === 'done' && completionError) {
        const message = completionError
        completionError = undefined
        throw new Error(message)
      }
      const index = attempts.findIndex(
        (row) => row.changeId === changeId && row.attempt === input.attempt,
      )
      const previous = attempts[index]
      const attempt = {
        ...stamp,
        ...input,
        id: previous?.id ?? newRecordId(),
        changeId,
        idempotencyKey: input.idempotencyKey ?? previous?.idempotencyKey ?? null,
        outputs: input.outputs ?? previous?.outputs ?? null,
        error: input.error ?? null,
        remedy: input.remedy ?? null,
        waitName: null,
        startedAt: null,
        endedAt: null,
        waitPayload: null,
      }
      if (previous) attempts[index] = attempt
      else attempts.push(attempt)
      return attempt
    },
    writeLifecycleResourceIntent: async (changeId, input) => {
      const resources = input.kind === 'tree' ? trees : children
      const key = input.kind === 'tree' ? changeId : `${changeId}:${input.kind}:${input.name}`
      const tree = resources.get(key) ?? {
        ...stamp,
        ...input,
        id: newRecordId(),
        changeId,
        observedAt: null,
        path: input.path ?? null,
        branch: input.branch ?? null,
        parentId: input.parentId ?? null,
        name: input.name ?? null,
        undo: input.undo ?? null,
      }
      resources.set(key, tree)
      return tree
    },
    writeLifecycleResourceObservation: async (id, { observed, desired, undo }) => {
      const tree = [...trees.values(), ...children.values()].find((row) => row.id === id)!
      Object.assign(tree, { observed, desired: desired ?? tree.desired, undo: undo ?? tree.undo })
      return tree
    },
    listLifecycleClaims: async ({ resourceId }) => ({
      items: [...claims.values()].filter(
        (claim) => claim.resourceId === resourceId && !claim.clearedAt,
      ),
      nextCursor: null,
    }),
    takeLifecycleClaim: async (resourceId, input) => {
      const claim = {
        ...input,
        resourceId,
        id: newRecordId(),
        createdAt: nowIso(),
        liveUntil: input.liveUntil ?? null,
        clearedAt: null,
      }
      claims.set(claim.id, claim)
      return claim
    },
    clearLifecycleClaim: async (id) => {
      const claim = claims.get(id)!
      claim.clearedAt = nowIso()
      return claim
    },
  }
  return {
    client,
    changes,
    trees,
    attempts,
    openClaims: () => [...claims.values()].filter((claim) => !claim.clearedAt),
    failNextCompletion: (message: string) => {
      completionError = message
    },
  }
}
