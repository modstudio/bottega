import { afterEach, expect, spyOn, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  KeyedLifecycleChangeRecord,
  LifecycleAttemptRecord,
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
import { unpinnedFlow } from '../../test/fixtures/record-api-lifecycle.ts'
import { addRun } from '../../test/fixtures/store.ts'
import * as changeTreeRelease from '../close/change-tree-release.ts'
import { db } from '../database/db.ts'
import { boundTreeIdentity, selectChangeBinding } from '../lifecycle/change-binding.ts'
import { lifecycleService } from '../lifecycle/lifecycle-service.ts'
import { treeIdentity } from '../lifecycle/tree-identity.ts'
import * as projectLock from '../project/project-lock.ts'
import { projectAt } from '../project/projects.ts'
import { machineId } from '../record/machine-identity.ts'
import { RecordApiRequestError } from '../record/record-api-client-response.ts'
import * as worktreeRemove from '../worktree/worktree-remove.ts'
import {
  changeTreeOptions,
  claimRunChangeTree,
  finishClaimedChangeRunTree,
  finishClaimedRunTree,
  freshCandidates,
} from './run-change-tree-claim.ts'

afterEach(() => installRecordApiClient(null))

test('change tree claim keeps the existing base and branch precedence', () => {
  expect(
    changeTreeOptions(
      { baseRef: 'resume-base', existingBranch: 'resume-branch', existingBranchTip: 'resume-tip' },
      { commit: 'review-base' },
      { base: 'explicit-base' },
      { branch: 'task-branch', tip: 'task-tip' },
    ),
  ).toEqual({ explicitBase: 'resume-base', existingBranch: true })
  expect(
    changeTreeOptions(
      { existingBranch: 'resume-branch', existingBranchTip: 'pushed-tip' },
      null,
      { base: 'original-launch-base' },
      null,
    ),
  ).toEqual({ explicitBase: 'pushed-tip', existingBranch: true })
  expect(changeTreeOptions({}, null, {}, null)).toEqual({ existingBranch: false })
})

const freshDispatchScenarios = [
  'kept override',
  'prepare resume ref',
  'parallel attempt writes',
  'staggered during setup',
  'staggered after setup',
  'five abandoned setups',
] as const

test.each(freshDispatchScenarios)(
  'fresh dispatch allocates a separate change for %s',
  verifyFreshDispatch,
)

async function verifyFreshDispatch(scenario: (typeof freshDispatchScenarios)[number]) {
  const simultaneous = scenario === 'parallel attempt writes'
  const staggered = scenario.startsWith('staggered')
  const duringSetup = scenario === 'staggered during setup'
  const parallel = simultaneous || staggered
  const abandoned = scenario === 'five abandoned setups'
  const repository = gitRepository('fresh-change-attempt')
  const projectName = `fresh-change-attempt-${crypto.randomUUID()}`
  const projectId = addProject(projectName, repository)
  const priorSession = process.env.CLAUDE_CODE_SESSION_ID
  const first = lifecycleChange(projectId, 1)
  const second = lifecycleChange(projectId, 2)
  const recipePath = `${PLATFORM_SLUG}.jsonc`
  writeFileSync(
    join(repository, recipePath),
    JSON.stringify({
      worktree: {
        create: [
          {
            name: 'record launch values',
            run: {
              command: 'bun',
              args: [
                '-e',
                'await Bun.write(process.argv[1], process.argv[2] + "\\n" + process.argv[3])',
                '{path}/launch-values',
                '{seed}',
                '{key}',
              ],
            },
          },
        ],
      },
    }),
  )
  git(repository, 'add', recipePath)
  git(repository, 'commit', '-m', 'tracked recipe fixture')
  const tool = { branch: '{key}-orch-{id}', recipePath }
  const firstIdentity = treeIdentity(first, { path: repository, branchTemplate: tool.branch })
  const secondIdentity = treeIdentity(second, { path: repository, branchTemplate: tool.branch })
  const runId = addRun({
    agent: 'codex',
    job: 'implement',
    status: 'running',
    repo: projectName,
    projectRecordId: projectId,
  })
  try {
    process.env.CLAUDE_CODE_SESSION_ID = 'fresh-change-attempt-session'
    db()
      .query('UPDATE project SET settings=? WHERE record_id=?')
      .run(
        JSON.stringify({
          trunk: 'main',
          space: 'space-a',
          worktree: { branch: tool.branch, recipe: {} },
        }),
        projectId,
      )
    const keptOverrideBranch = 'legacy-run-branch'
    git(repository, 'branch', keptOverrideBranch, 'HEAD')
    const priorTree = {
      id: newRecordId(),
      changeId: first.id,
      parentId: null,
      name: null,
      machine: 'test-machine',
      kind: 'tree',
      path: firstIdentity.path,
      branch: keptOverrideBranch,
      desired: 'released',
      observed: 'absent',
      observedAt: null,
      epoch: first.epoch,
      undo: null,
      createdAt: first.createdAt,
      updatedAt: first.updatedAt,
    } satisfies LifecycleResourceRecord
    const resources = new Map<string, LifecycleResourceRecord>(
      parallel ? [] : [[priorTree.id, priorTree]],
    )
    const started = Promise.withResolvers<void>()
    const secondSelected = Promise.withResolvers<void>()
    const releaseSecondLease = Promise.withResolvers<void>()
    const secondFinished = Promise.withResolvers<void>()
    let leaseCalls = 0
    let arrivals = 0
    const attempts = new Map<string, LifecycleAttemptRecord>()
    const leaseUntil = new Date(Date.now() + 60_000).toISOString()
    const abandonedChanges = Array.from({ length: 5 }, () => ({ ...first, id: newRecordId() }))
    if (abandoned)
      for (const change of abandonedChanges)
        attempts.set(change.id, {
          id: newRecordId(),
          changeId: change.id,
          stage: 'provision',
          attempt: 1,
          status: 'running',
          idempotencyKey: newRecordId(),
        } as LifecycleAttemptRecord)
    const client = createMemoryRecordApiClient()
    installRecordApiClient({
      ...client,
      whoami: async () => ({
        user: { id: 'user-a' },
        activeSpaceId: 'space-a',
        personalSpaceId: 'space-a',
        memberships: [{ space_id: 'space-a', slug: 'space-a', role: 'owner', permission: 'write' }],
      }),
      listLifecycleChanges: async () => ({
        items: abandoned ? abandonedChanges : [first],
        nextCursor: null,
      }),
      openLifecycleChange: async () => second,
      takeLifecycleLease: async (changeId) => {
        if (staggered && changeId === first.id) {
          leaseCalls += 1
          if (leaseCalls === 1) await secondSelected.promise
          else {
            secondSelected.resolve()
            await releaseSecondLease.promise
          }
        }
        return { epoch: second.epoch, leaseUntil }
      },
      getLifecycleChange: async () => ({
        ...first,
        ...unpinnedFlow,
        ownerSession: 'fresh-change-attempt-session',
        ownerMachine: machineId(),
        leaseUntil,
      }),
      listLifecycleAttempts: async ({ changeId }) => ({
        items: [...attempts.values()].filter((row) => row.changeId === changeId),
        nextCursor: null,
      }),
      listLifecycleResources: async (input) => ({
        items: [...resources.values()].filter((resource) => resource.changeId === input.changeId),
        nextCursor: null,
      }),
      listLifecycleClaims: async () => ({ items: [], nextCursor: null }),
      writeLifecycleAttempt: async (changeId, input) => {
        if (simultaneous && changeId === first.id && input.status === 'running') {
          arrivals += 1
          if (arrivals === 2) started.resolve()
          await started.promise
          if (attempts.has(changeId))
            throw new RecordApiRequestError(
              'lifecycle write lost its lease or requested a disallowed transition',
              'refused',
              409,
              'lifecycle_write_fenced',
            )
        }
        const row = {
          ...input,
          changeId,
          id: crypto.randomUUID(),
          createdAt: first.createdAt,
          updatedAt: first.updatedAt,
        } as LifecycleAttemptRecord
        attempts.set(changeId, row)
        if (duringSetup && changeId === first.id && input.idempotencyKey === runId) {
          releaseSecondLease.resolve()
          await secondFinished.promise
        }
        return row
      },
      writeLifecycleResourceIntent: async (changeId, input) => {
        const resource = {
          id: newRecordId(),
          changeId,
          parentId: input.parentId ?? null,
          name: input.name ?? null,
          machine: input.machine,
          kind: input.kind,
          path: input.path ?? null,
          branch: input.branch ?? null,
          desired: input.desired,
          observed: input.observed,
          observedAt: null,
          epoch: input.epoch,
          undo: input.undo ?? null,
          createdAt: second.createdAt,
          updatedAt: second.updatedAt,
        } satisfies LifecycleResourceRecord
        resources.set(resource.id, resource)
        return resource
      },
      writeLifecycleResourceObservation: async (id, input) => {
        const resource = resources.get(id)!
        const updated = {
          ...resource,
          desired: input.desired ?? resource.desired,
          observed: input.observed,
        }
        resources.set(id, updated)
        return updated
      },
      takeLifecycleClaim: async (resourceId, input) => ({
        id: newRecordId(),
        resourceId,
        holderKind: input.holderKind,
        holderId: input.holderId,
        machine: input.machine,
        liveUntil: input.liveUntil ?? null,
        createdAt: second.createdAt,
        clearedAt: null,
      }),
      clearLifecycleClaim: async () => ({}) as never,
    })
    const project = projectAt(repository)!

    const prepareBranchChangesRef = scenario === 'prepare resume ref'
    const createLock = spyOn(projectLock, 'withWorktreeCreateLock')
    const input = {
      seed: '--bundle=minimal',
      project,
      launchKey: 'DEV-2928',
      callerCwd: repository,
      repoRoot: repository,
      tool,
      explicitBase: 'HEAD',
      existingBranch: false,
      runId,
      conversationRootId: runId,
      runProjectId: projectId,
      prepareBranchChangesRef,
      prepareBranch: () => {
        if (prepareBranchChangesRef) expect(createLock).toHaveBeenCalledTimes(1)
        else if (!parallel) expect(createLock).not.toHaveBeenCalled()
      },
      record: () => {},
      recordRecipeResource: () => {},
      claimRecipePort: () => 41_000,
    }
    db().query('UPDATE run SET pid=? WHERE record_id=?').run(process.pid, runId)
    const firstLaunch = claimRunChangeTree(input).finally(() => {
      createLock.mockRestore()
      if (staggered) releaseSecondLease.resolve()
    })
    const results = parallel
      ? await Promise.allSettled([
          firstLaunch,
          claimRunChangeTree({
            ...input,
            runId: addRun({
              agent: 'codex',
              job: 'implement',
              status: 'running',
              repo: projectName,
              projectRecordId: projectId,
            }),
          }).finally(() => secondFinished.resolve()),
        ]).then((outcomes) =>
          outcomes.map((outcome) => {
            if (outcome.status === 'rejected') throw outcome.reason
            return outcome.value
          }),
        )
      : [await firstLaunch]
    expect(results.map((result) => result.changeId).sort()).toEqual(
      (parallel ? [first.id, second.id] : [second.id]).sort(),
    )
    if (simultaneous) expect(arrivals).toBe(2)
    if (staggered) {
      expect(leaseCalls).toBe(2)
      expect(attempts.get(first.id)?.attempt).toBe(1)
    }
    const claimed = results.find((result) => result.changeId === second.id)!

    expect(
      db()
        .query(
          'SELECT provisioning_kind, provisioning_ms, provisioning_outcome FROM run WHERE record_id=?',
        )
        .get(runId),
    ).toEqual({
      provisioning_kind: 'writer',
      provisioning_ms: expect.any(Number),
      provisioning_outcome: 'ok',
    })
    expect(claimed.changeId).toBe(second.id)
    expect(claimed.worktree.branch).toBe(secondIdentity.branch)
    expect(readFileSync(join(claimed.worktree.path, 'launch-values'), 'utf8')).toBe(
      '--bundle=minimal\nDEV-2928',
    )
    expect(git(repository, 'show-ref', '--verify', `refs/heads/${keptOverrideBranch}`)).toContain(
      keptOverrideBranch,
    )
    expect(
      git(repository, 'show-ref', '--verify', `refs/heads/${secondIdentity.branch}`),
    ).toContain(secondIdentity.branch)
  } finally {
    if (priorSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID
    else process.env.CLAUDE_CODE_SESSION_ID = priorSession
    removeGitRepository(firstIdentity.path)
    removeGitRepository(secondIdentity.path)
    removeGitRepository(repository)
  }
}

function lifecycleChange(projectId: string, attempt: number): KeyedLifecycleChangeRecord {
  return {
    id: newRecordId(),
    projectId,
    taskKey: 'DEV-2928',
    attempt,
    mode: 'default',
    number: null,
    kind: null,
    currentAt: null,
    currentStage: null,
    outcome: null,
    ownerSession: null,
    ownerMachine: null,
    leaseUntil: null,
    epoch: attempt,
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
  }
}

test.each(['mismatch', 'stopped', 'ancestry'] as const)(
  'a failed adopted tree (%s) preserves dirty files',
  (scenario) => {
    const repo = gitRepository('adopted-start-failure')
    const path = `${repo}-adopted`
    const remove = spyOn(worktreeRemove, 'removeFor').mockImplementation(() => ({
      removed: false,
      detail: 'fixture',
    }))
    try {
      const base = git(repo, 'rev-parse', 'HEAD')
      git(repo, 'worktree', 'add', '-b', 'adopted', path)
      writeFileSync(join(path, 'state.txt'), 'adopted change\n')
      git(path, 'add', 'state.txt')
      git(path, 'commit', '-m', 'adopted change')
      const tip = git(path, 'rev-parse', 'HEAD')
      writeFileSync(join(path, 'state.txt'), 'uncommitted\n')
      const runId = addRun({
        agent: 'codex',
        job: 'implement',
        status: scenario === 'stopped' ? 'stopped' : 'running',
      })
      const input = {
        created: { path, repoRoot: repo, base: tip, branch: 'adopted' },
        treeCreated: false,
        resumePlan:
          scenario === 'mismatch'
            ? {
                action: 'recreate-then-restore' as const,
                branch: 'adopted',
                existingBranch: 'adopted',
                tip: base,
                tipSource: 'retained ref' as const,
                rootId: runId,
              }
            : undefined,
        runId,
        callerCwd: repo,
        options: { carry: scenario === 'ancestry' },
        resolvedTaskBranch: null,
        reviewTarget: null,
      }
      expect(() => finishClaimedRunTree(input)).toThrow(
        scenario === 'mismatch'
          ? 'postcondition failed'
          : scenario === 'stopped'
            ? 'was stopped'
            : 'behind or diverged',
      )
      expect(remove).not.toHaveBeenCalled()
      expect(git(path, 'rev-parse', 'HEAD')).toBe(tip)
      expect(readFileSync(join(path, 'state.txt'), 'utf8')).toBe('uncommitted\n')
    } finally {
      remove.mockRestore()
      removeGitRepository(path)
      removeGitRepository(repo)
    }
  },
)

test('a stop after setup uses the guarded release for a newly created change tree', async () => {
  const repoRoot = gitRepository('stopped-locked-change-tree')
  const path = `${repoRoot}-tree`
  const release = spyOn(changeTreeRelease, 'releaseChangeTreeByPath').mockResolvedValue({
    matched: true,
    result: { reports: [{ kind: 'released' }] },
  })
  const remove = spyOn(worktreeRemove, 'removeFor').mockReturnValue({
    removed: false,
    detail: 'locked',
  })
  try {
    const base = git(repoRoot, 'rev-parse', 'HEAD')
    const changeId = newRecordId()
    git(repoRoot, 'worktree', 'add', '-b', 'fixture', path)
    git(repoRoot, 'worktree', 'lock', '--reason', `${PLATFORM_SLUG} ${changeId} e1`, path)
    const runId = addRun({ agent: 'codex', job: 'implement', status: 'stopped' })
    await expect(
      Promise.resolve().then(() =>
        finishClaimedChangeRunTree(
          {
            created: { path, repoRoot, base, branch: 'fixture' },
            treeCreated: true,
            resumePlan: undefined,
            runId,
            callerCwd: repoRoot,
            options: {},
            resolvedTaskBranch: null,
            reviewTarget: null,
          },
          runId,
        ),
      ),
    ).rejects.toThrow('was stopped')
    expect(release).toHaveBeenCalledWith(expect.objectContaining({ path, holderId: runId }))
    expect(remove).not.toHaveBeenCalled()
  } finally {
    release.mockRestore()
    remove.mockRestore()
    removeGitRepository(path)
    removeGitRepository(repoRoot)
  }
})

test('a fresh tree uses a new change and branch while the landed change is still open', async () => {
  const landed = lifecycleChange(newRecordId(), 1)
  const next = lifecycleChange(landed.projectId, 2)
  const projectTree = { path: '/no-tree', branchTemplate: '{key}-orch-{id}' }
  const client = {
    ...createMemoryRecordApiClient(),
    listLifecycleChanges: async () => ({ items: [landed], nextCursor: null }),
    listLifecycleAttempts: async () => ({
      items: [{ stage: 'land', status: 'done', attempt: 1 } as LifecycleAttemptRecord],
      nextCursor: null,
    }),
    listLifecycleResources: async () => ({ items: [], nextCursor: null }),
    openLifecycleChange: async () => next,
    takeLifecycleLease: async () => ({ epoch: 2, leaseUntil: new Date().toISOString() }),
  }
  const service = lifecycleService(client)
  const destination = { destinationSpaceId: 'space' }
  const selected = await service.openOrReuse(
    {
      projectId: landed.projectId,
      taskKey: landed.taskKey,
      mode: landed.mode,
      session: 'caller',
      machine: 'local',
      ttlSeconds: 60,
    },
    destination,
    async (changes, branches) =>
      selectChangeBinding(
        await freshCandidates({
          changes,
          service,
          destination,
          projectTree,
          excluded: new Set(),
          runId: 'next-run',
        }),
        projectTree,
        branches,
        { kind: 'fresh' },
        () => false,
      ).change,
  )
  expect(selected.id).toBe(next.id)
  expect(boundTreeIdentity(selected, projectTree, null).branch).not.toBe(
    treeIdentity(landed, projectTree).branch,
  )
})
