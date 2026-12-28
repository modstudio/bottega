import { afterEach, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  LifecycleChangeRecord,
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
import { db } from '../database/db.ts'
import { treeIdentity } from '../lifecycle/tree-identity.ts'
import { projectAt } from '../project/projects.ts'
import { changeTreeOptions, claimRunChangeTree } from './run-change-tree-claim.ts'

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
  expect(changeTreeOptions({}, null, {}, null)).toEqual({ existingBranch: false })
})

test('a fresh run after an override change opens the next change instead of recreating its kept branch', async () => {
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
          worktree: { create_through_change: true, branch: tool.branch, recipe: {} },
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
    const resources = new Map<string, LifecycleResourceRecord>([[priorTree.id, priorTree]])
    const client = createMemoryRecordApiClient()
    installRecordApiClient({
      ...client,
      whoami: async () => ({
        user: { id: 'user-a' },
        activeSpaceId: 'space-a',
        personalSpaceId: 'space-a',
        memberships: [{ space_id: 'space-a', slug: 'space-a', role: 'owner', permission: 'write' }],
      }),
      listLifecycleChanges: async () => ({ items: [first], nextCursor: null }),
      openLifecycleChange: async () => second,
      takeLifecycleLease: async () => ({
        epoch: second.epoch,
        leaseUntil: '2026-12-19T01:00:00.000Z',
      }),
      listLifecycleAttempts: async () => ({ items: [], nextCursor: null }),
      listLifecycleResources: async (input) => ({
        items: [...resources.values()].filter((resource) => resource.changeId === input.changeId),
        nextCursor: null,
      }),
      listLifecycleClaims: async () => ({ items: [], nextCursor: null }),
      writeLifecycleAttempt: async () => ({}) as never,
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

    const claimed = await claimRunChangeTree({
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
      prepareBranch: () => {},
      record: () => {},
      recordRecipeResource: () => {},
      claimRecipePort: () => 41_000,
    })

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
    removeGitRepository(secondIdentity.path)
    removeGitRepository(repository)
  }
})

function lifecycleChange(projectId: string, attempt: number): LifecycleChangeRecord {
  return {
    id: newRecordId(),
    projectId,
    taskKey: 'DEV-2928',
    attempt,
    mode: 'default',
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
