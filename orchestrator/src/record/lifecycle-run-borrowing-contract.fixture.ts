import { expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { LifecycleFlowPin } from '../../../shared/lifecycle-contract.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { resolveRequestSession, withRequestSession } from '../../../shared/request-session.ts'
import {
  addProject,
  git,
  gitRepository,
  removeGitRepository,
} from '../../test/fixtures/offline-branch-landing.ts'
import { installRecordApiClient } from '../../test/fixtures/record-api.ts'
import { db } from '../database/db.ts'
import { claimRunFlowWorkspace } from '../run/run-flow-workspace.ts'
import { seedDefinitions, setupHosted } from '../workflow/flow-command-contract.fixture.ts'
import { machineId } from './machine-identity.ts'
import type { RecordLifecycleClient } from './record-api-client-lifecycle.ts'
import { localLifecycleClient } from './record-lifecycle-local.ts'

const session = 'shared-run-borrowing'
const destination = { destinationSpaceId: '' }

export function lifecycleRunBorrowingContract(
  hostedStore: (() => RecordLifecycleClient) | null,
  hostedProject: () => string,
  hostedPin: () => LifecycleFlowPin,
) {
  test('a writing run provisions its numbered flow once and a second run borrows the same tree', async () => {
    const repo = gitRepository('shared-flow-run')
    try {
      const localId = addProject('fixture', repo)
      const id = hostedStore ? hostedProject() : localId
      const store = hostedStore?.() ?? localLifecycleClient()
      if (hostedStore) setupHosted(db(), id, store, [])
      const pin = hostedStore
        ? hostedPin()
        : {
            workflowVersionId: newRecordId(),
            catalogueVersionId: newRecordId(),
            arguments: {},
            stepPlan: [],
          }
      seedDefinitions(db(), pin)
      const recipePath = `${PLATFORM_SLUG}.jsonc`
      writeFileSync(join(repo, recipePath), JSON.stringify({ worktree: { create: [] } }))
      git(repo, 'add', recipePath)
      git(repo, 'commit', '-m', 'tracked recipe')
      db().run('UPDATE project SET settings=json_patch(settings, ?) WHERE record_id=?', [
        JSON.stringify({ trunk: 'main', worktree: { branch: '{key}-orch-{id}', recipePath } }),
        id,
      ])
      await proveRunBorrowing(store, id, pin, repo)
    } finally {
      if (hostedStore) installRecordApiClient(null)
      removeGitRepository(repo)
    }
  }, 20_000)
}

async function proveRunBorrowing(
  store: RecordLifecycleClient,
  projectId: string,
  pin: LifecycleFlowPin,
  repo: string,
) {
  const key = 'DEV-3154-SHARED'
  const flow = await store.openLifecycleFlow(
    { projectId, session, machine: machineId() },
    destination,
  )
  const lease = { session, epoch: flow.epoch }
  await store.assignLifecycleFlow({ id: flow.id, taskKey: key, kind: 'fix', ...lease }, destination)
  await store.moveLifecycleFlow(
    flow.id,
    {
      ...lease,
      pin,
      open: { step: 'first', stage: 'implement', idempotencyKey: 'run-borrowing-first' },
    },
    destination,
  )
  const caller = resolveRequestSession({
    meta: { sessionId: session },
    published: { kind: 'absent' },
  })
  if (caller.kind !== 'session') throw new Error(caller.reason)
  const claim = (base?: string) =>
    withRequestSession(caller.value, () => claimRunFlowWorkspace({ cwd: repo, key, base }))
  const first = await claim('HEAD')
  if (first.kind !== 'attach' || !first.candidate.worktree)
    throw new Error('expected the first run to provision and attach')
  const { branch, worktree } = first.candidate
  git(worktree.path, 'commit', '--allow-empty', '-m', 'first run work')
  expect(await claim()).toMatchObject({
    kind: 'attach',
    candidate: {
      branch,
      worktree: { path: worktree.path, base: git(worktree.path, 'rev-parse', 'HEAD') },
    },
  })
  expect(
    (await store.listLifecycleChanges({ projectId, taskKey: key }, destination)).items.map(
      ({ id }) => id,
    ),
  ).toEqual([flow.id])
  expect(git(repo, 'branch', '--list', '--format=%(refname:short)', `${key}-*`)).toBe(branch)
}
