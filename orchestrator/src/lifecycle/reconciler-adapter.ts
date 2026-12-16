// concern: lifecycle reconciler machine adapter
/** Gathers local liveness and git facts for the hosted change-tree reconciler. */

import { existsSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  LifecycleChangeRecord,
  LifecycleClaimRecord,
} from '../../../shared/lifecycle-contract.ts'
import { archiveBranchDisposal } from '../branch/branch-disposal.ts'
import { sessionId, tryWriteContention } from '../database/db.ts'
import { git, gitRaw, gitResult, worktreeListPorcelainZ } from '../git/git-environment.ts'
import { isAncestorOrThrow } from '../lineage/lineage-git.ts'
import { projects } from '../project/project-read.ts'
import { machineId } from '../record/machine-identity.ts'
import { recordApiClient } from '../record/record-api-client.ts'
import { requireProjectRecordDestination } from '../record/record-project-destination-client.ts'
import { processTableSnapshot, processWorkingDirectories } from '../resources/process-inventory.ts'
import { ancestorChain } from '../resources/session-process-anchoring.ts'
import { runLeaseState } from '../run/run-lease.ts'
import { observedChangeWorktree, observedChangeWorktrees } from '../worktree/worktree-create.ts'
import {
  branchTip,
  removeBranch,
  teardownChangeTreeChildren,
  unmergedBranch,
} from '../worktree/worktree-remove.ts'
import type { Worktree } from '../worktree/worktree-types.ts'
import { LiveClaimRemovalError, teardownChangeTree } from './change-tree-teardown.ts'
import { type LifecycleService, lifecycleService } from './lifecycle-service.ts'
import {
  type MayReleaseDecision,
  mayRelease,
  type ReleaseObservation,
} from './may-release.ts'
import { type ReconcilerPorts, reconcileChangeTrees } from './reconciler.ts'
import { parseChangeTreeLockReason } from './tree-identity.ts'

type Destination = Parameters<LifecycleService['resources']>[1]
type Row = Awaited<ReturnType<ReconcilerPorts['listTrees']>>[number] & {
  projectName: string
  projectPath: string
  landingBranch: string
  destination: Destination
}

export const changeTreeProjects = <T>(active: readonly T[], retired: readonly T[]): T[] => [
  ...active,
  ...retired,
]

const allProjects = () => changeTreeProjects(projects(), projects({ retired: true }))

type OrphanReport = { changeId: string; kind: string; reason: string }

async function projectLifecycleChanges(
  service: LifecycleService,
  projectId: string,
  destination: Destination,
): Promise<LifecycleChangeRecord[]> {
  const changes: LifecycleChangeRecord[] = []
  let after: string | undefined
  do {
    const page = await service.list({ projectId, after }, destination)
    changes.push(...page.items)
    after = page.nextCursor ?? undefined
  } while (after)
  return changes
}

async function adoptProjectOrphans(input: {
  service: LifecycleService
  session: string
  machine: string
  selector?: string
  project: ReturnType<typeof allProjects>[number]
  destination: Destination
}): Promise<OrphanReport[]> {
  const reports: OrphanReport[] = []
  const changes = await projectLifecycleChanges(
    input.service,
    input.project.recordId,
    input.destination,
  )
  const byId = new Map(changes.map((change) => [change.id, change]))
  for (const found of observedChangeWorktrees(worktreeListPorcelainZ(input.project.path))) {
    if (!found.locked) continue
    const owner = parseChangeTreeLockReason(found.lockReason)
    if (!owner) continue
    const change = byId.get(owner.changeId)
    if (input.selector && owner.changeId !== input.selector && change?.taskKey !== input.selector)
      continue
    if (!change) {
      reports.push({
        changeId: owner.changeId,
        kind: 'stop',
        reason: `unknown owner: locked worktree ${found.path} names no recorded change`,
      })
      continue
    }
    const resources = await input.service.resources({ changeId: change.id }, input.destination)
    if (resources.some((resource) => resource.kind === 'tree')) continue
    const lease = await input.service.takeLease(
      change.id,
      { session: input.session, machine: input.machine, ttlSeconds: 900 },
      input.destination,
    )
    try {
      await input.service.writeResourceIntent(
        change.id,
        {
          session: input.session,
          epoch: lease.epoch,
          machine: input.machine,
          kind: 'tree',
          path: found.path,
          branch: found.branch,
          desired: change.outcome === null ? 'present' : 'released',
          observed: 'present',
        },
        input.destination,
      )
    } finally {
      await input.service.releaseLease(
        change.id,
        { session: input.session, epoch: lease.epoch },
        input.destination,
      )
    }
  }
  return reports
}

async function adoptOrphanFindings(input: {
  service: LifecycleService
  session: string
  machine: string
  selector?: string
}): Promise<OrphanReport[]> {
  const reports: OrphanReport[] = []
  const client = recordApiClient()
  for (const project of allProjects()) {
    if (!project.settings.worktree?.create_through_change) continue
    const destination = {
      destinationSpaceId: await requireProjectRecordDestination(
        project.name,
        project.settings,
        client,
      ),
    }
    reports.push(...(await adoptProjectOrphans({ ...input, project, destination })))
  }
  return reports
}

async function projectChangeRows(input: {
  project: ReturnType<typeof allProjects>[number]
  selector: string | undefined
  includeSettled: boolean
  service: LifecycleService
  destination: Destination
}): Promise<Row[]> {
  const rows: Row[] = []
  let after: string | undefined
  do {
    const page = await input.service.list(
      { projectId: input.project.recordId, after },
      input.destination,
    )
    for (const change of page.items) {
      if (input.selector && change.id !== input.selector && change.taskKey !== input.selector)
        continue
      const resources = await input.service.resources({ changeId: change.id }, input.destination)
      const tree = resources.find((item) => item.kind === 'tree')
      if (
        !tree ||
        (!input.includeSettled && tree.desired === tree.observed && change.outcome === null)
      )
        continue
      rows.push({
        change,
        tree,
        projectName: input.project.name,
        projectPath: input.project.path,
        landingBranch: input.project.settings.trunk ?? 'main',
        destination: input.destination,
      })
    }
    after = page.nextCursor ?? undefined
  } while (after)
  return rows
}

async function changeRows(selector: string | undefined, includeSettled = false): Promise<Row[]> {
  const client = recordApiClient()
  const service = lifecycleService(client)
  const rows: Row[] = []
  for (const project of allProjects()) {
    if (!project.settings.worktree?.create_through_change) continue
    const destination = {
      destinationSpaceId: await requireProjectRecordDestination(
        project.name,
        project.settings,
        client,
      ),
    }
    rows.push(
      ...(await projectChangeRows({ project, selector, includeSettled, service, destination })),
    )
  }
  return rows
}

const pathInside = (path: string, tree: string) => path === tree || path.startsWith(`${tree}/`)

function processClaims(path: string): { ids: string[]; durationMs: number } {
  const started = performance.now()
  const tree = existsSync(path) ? realpathSync(path) : resolve(path)
  const observed = processWorkingDirectories()
  if (observed.error) throw new Error(`process cwd scan failed: ${observed.error}`)
  const snapshot = processTableSnapshot()
  const excluded = new Set([
    process.pid,
    ...(snapshot.error ? [] : ancestorChain(process.pid, snapshot.facts)),
  ])
  const ids = [...observed.values]
    .filter(([pid, cwd]) => !excluded.has(pid) && pathInside(resolve(cwd), tree))
    .map(([pid]) => String(pid))
  return { ids, durationMs: performance.now() - started }
}

function observe(row: Row): ReleaseObservation & { cwdScanMs: number; processIds: string[] } {
  const present = row.tree.path
    ? observedChangeWorktree(worktreeListPorcelainZ(row.projectPath), row.tree.path)
    : null
  const processes = row.tree.path ? processClaims(row.tree.path) : { ids: [], durationMs: 0 }
  const branch = row.tree.branch
  return {
    present: present !== null,
    lockReason: present?.lockReason ?? null,
    dirty:
      row.tree.path && existsSync(row.tree.path)
        ? gitRaw(['status', '--porcelain=v1', '-z', '--untracked-files=all'], row.tree.path)
            .split('\0')
            .filter(Boolean)
        : [],
    landed: Boolean(
      branch && isAncestorOrThrow(row.projectPath, branch, `origin/${row.landingBranch}`),
    ),
    unpushed: branch ? (unmergedBranch(row.projectPath, branch, null)?.count ?? 0) : 0,
    cwdScanMs: processes.durationMs,
    processIds: processes.ids,
  }
}

function worktree(row: Row): Worktree {
  if (!row.tree.path || !row.tree.branch) throw new Error('tree lifecycle row lacks path or branch')
  return {
    path: row.tree.path,
    branch: row.tree.branch,
    base: '',
    repoRoot: row.projectPath,
    source: 'recipe',
    mintedBranch: row.tree.branch,
  }
}

async function archive(row: Row): Promise<void> {
  if (!row.tree.branch) throw new Error('cannot archive a tree without a branch')
  const tip = branchTip(row.projectPath, row.tree.branch)
  if (!tip) throw new Error(`cannot archive missing branch ${row.tree.branch}`)
  archiveBranchDisposal({
    projectName: row.projectName,
    branch: row.tree.branch,
    tip,
    taskKey: row.change.taskKey,
    reason: 'change-release',
    note: `change-tree release ${row.change.id}`,
  })
}

async function takeRowLease(input: {
  row: Row
  service: LifecycleService
  session: string
  machine: string
}): Promise<Row> {
  const lease = await input.service.takeLease(
    input.row.change.id,
    {
      session: input.session,
      machine: input.machine,
      ttlSeconds: 900,
    },
    input.row.destination,
  )
  const tree = await input.service.writeResourceObservation(
    input.row.tree.id,
    {
      session: input.session,
      epoch: lease.epoch,
      machine: input.machine,
      observed: input.row.tree.observed,
      desired: input.row.change.outcome === null ? input.row.tree.desired : 'released',
    },
    input.row.destination,
  )
  return {
    ...input.row,
    change: { ...input.row.change, epoch: lease.epoch, leaseUntil: lease.leaseUntil },
    tree,
  }
}

export function assertPlainRemovalHasNoLiveClaim(decision: MayReleaseDecision): void {
  if (decision.kind === 'keep' && decision.reason.startsWith('live claim:'))
    throw new LiveClaimRemovalError(decision.reason)
}

function teardownRecordedChangeTree(input: {
  row: Row
  decision: Extract<MayReleaseDecision, { kind: 'release' | 'archive-then-release' }>
  observation: ReleaseObservation
  service: LifecycleService
  machine: string
  ownerSession: string
}) {
  const tip = input.row.tree.branch ? branchTip(input.row.projectPath, input.row.tree.branch) : null
  let lastFreshDecision: MayReleaseDecision = input.decision
  return teardownChangeTree({
    decision: input.decision,
    landed: input.observation.landed,
    unpushed: input.observation.unpushed,
    ports: {
      teardownChildren: async () => {
        const result = teardownChangeTreeChildren({
          worktree: worktree(input.row),
          changeId: input.row.change.id,
        })
        if (!result.ok) throw new Error(`${result.step}: ${result.detail}`)
      },
      archiveBranch: () => archive(input.row),
      refreshDecision: async () => {
        const claims = await input.service.claims(
          { resourceId: input.row.tree.id },
          input.row.destination,
        )
        const liveClaims = claims
          .filter(
            (claim) => claim.holderKind === 'attempt' && runLeaseState(claim.holderId) === 'held',
          )
          .map((claim) => ({ holderKind: claim.holderKind, holderId: claim.holderId }))
        const fresh = observe(input.row)
        liveClaims.push(
          ...fresh.processIds.map((holderId) => ({ holderKind: 'process' as const, holderId })),
        )
        lastFreshDecision = mayRelease({
          tree: input.row.tree,
          changeEpoch: input.row.change.epoch,
          changeKey: input.row.change.taskKey,
          machine: input.machine,
          liveClaims,
          observation: fresh,
        })
        return { decision: lastFreshDecision, present: fresh.present }
      },
      unlock: async () => {
        git(['worktree', 'unlock', input.row.tree.path!], input.row.projectPath)
      },
      removePlain: async () => {
        assertPlainRemovalHasNoLiveClaim(lastFreshDecision)
        const removed = gitResult(
          ['worktree', 'remove', input.row.tree.path!],
          input.row.projectPath,
        )
        return removed.ok ? { ok: true } : { ok: false, message: removed.stderr }
      },
      recordKeep: async (message) => {
        await input.service.writeAttempt(
          input.row.change.id,
          {
            session: input.ownerSession,
            epoch: input.row.change.epoch,
            stage: 'clean',
            attempt: input.row.change.attempt,
            status: 'waiting',
            error: message,
            remedy: `commit the files, or run ${PLATFORM_SLUG} tree reclaim ${input.row.change.taskKey}`,
          },
          input.row.destination,
        )
      },
      deleteBranch: async () => {
        if (input.row.tree.branch) removeBranch(input.row.projectPath, input.row.tree.branch, tip)
      },
      observeAbsent: async () => {
        await input.service.writeResourceObservation(
          input.row.tree.id,
          {
            session: input.ownerSession,
            epoch: input.row.change.epoch,
            machine: input.machine,
            observed: 'absent',
          },
          input.row.destination,
        )
      },
    },
  })
}

function machineReconcilerPorts(input: {
  rows: Row[]
  service: LifecycleService
  machine: string
  ownerSession: string
}): ReconcilerPorts {
  const byResource = new Map(input.rows.map((row) => [row.tree.id, row]))
  return {
    listTrees: async () => input.rows,
    listClaims: async (resourceId) => {
      const row = byResource.get(resourceId)!
      return input.service.claims({ resourceId }, row.destination)
    },
    attemptAlive: async (holderId) => runLeaseState(holderId) === 'held',
    clearClaim: async (claim: LifecycleClaimRecord) => {
      const row = byResource.get(claim.resourceId)!
      await input.service.clearClaim(claim.id, { machine: input.machine }, row.destination)
    },
    observe: async (row) => observe(row as Row),
    teardown: async (candidate, decision, observation) =>
      teardownRecordedChangeTree({
        row: candidate as Row,
        decision,
        observation,
        service: input.service,
        machine: input.machine,
        ownerSession: input.ownerSession,
      }),
    recordMeasure: ({ durationMs, cwdScanMs, outcomes }) => {
      tryWriteContention({
        sessionId: input.ownerSession,
        resourceKind: 'lock',
        resourceKey: input.machine,
        eventKind: 'wait',
        durationMs,
        cause: `cwd=${cwdScanMs.toFixed(1)}ms outcomes=${JSON.stringify(outcomes)}`,
      })
    },
  }
}

export async function reconcileMachineChangeTrees(
  selector?: string,
): Promise<import('./reconciler.ts').ReconcilePassResult> {
  const started = performance.now()
  const client = recordApiClient()
  const service = lifecycleService(client)
  const machine = machineId()
  const ownerSession = sessionId()
  if (!ownerSession) throw new Error('change reconciliation requires an active session identity')
  const orphanReports = await adoptOrphanFindings({
    service,
    session: ownerSession,
    machine,
    selector,
  })
  const rows: Row[] = []
  for (const row of await changeRows(selector))
    rows.push(await takeRowLease({ row, service, session: ownerSession, machine }))
  try {
    const result = await reconcileChangeTrees({
      machine,
      startedAt: started,
      initialReports: orphanReports,
      ports: machineReconcilerPorts({ rows, service, machine, ownerSession }),
    })
    return result
  } finally {
    for (const row of rows)
      await service.releaseLease(
        row.change.id,
        { session: ownerSession, epoch: row.change.epoch },
        row.destination,
      )
  }
}

export async function releaseChangeTreeByPath(input: {
  path: string
  holderId?: string
}): Promise<
  { matched: false } | { matched: true; result: import('./reconciler.ts').ReconcilePassResult }
> {
  const candidates = (await changeRows(undefined, true)).filter(
    (row) => row.tree.path && resolve(row.tree.path) === resolve(input.path),
  )
  if (candidates.length === 0) return { matched: false }
  if (candidates.length !== 1) throw new Error(`more than one change tree records ${input.path}`)
  const service = lifecycleService(recordApiClient())
  const ownerSession = sessionId()
  if (!ownerSession) throw new Error('change tree release requires an active session identity')
  const machine = machineId()
  const row = await takeRowLease({ row: candidates[0]!, service, session: ownerSession, machine })
  try {
    if (input.holderId) {
      const claims = await service.claims({ resourceId: row.tree.id }, row.destination)
      for (const claim of claims)
        if (claim.holderKind === 'attempt' && claim.holderId === input.holderId)
          await service.clearClaim(claim.id, { machine }, row.destination)
    }
    await service.writeResourceObservation(
      row.tree.id,
      {
        session: ownerSession,
        epoch: row.change.epoch,
        machine,
        observed: row.tree.observed,
        desired: 'released',
      },
      row.destination,
    )
  } finally {
    await service.releaseLease(
      row.change.id,
      { session: ownerSession, epoch: row.change.epoch },
      row.destination,
    )
  }
  return { matched: true, result: await reconcileMachineChangeTrees(row.change.id) }
}

export async function isChangeTreePath(path: string): Promise<boolean> {
  return (await changeRows(undefined, true)).some(
    (row) => row.tree.path && resolve(row.tree.path) === resolve(path),
  )
}

export async function reclaimMachineChangeTree(selector: string): Promise<void> {
  const rows = await changeRows(selector, true)
  if (rows.length !== 1)
    throw new Error(
      rows.length === 0
        ? `no change tree matches ${selector}`
        : `more than one change tree matches ${selector}; pass its change id`,
    )
  let row = rows[0]!
  const machine = machineId()
  if (row.tree.machine !== machine)
    throw new Error(`change tree belongs to machine ${row.tree.machine}, not ${machine}`)
  const service = lifecycleService(recordApiClient())
  const ownerSession = sessionId()
  if (!ownerSession) throw new Error('change tree reclaim requires an active session identity')
  row = await takeRowLease({ row, service, session: ownerSession, machine })
  try {
    const claims = await service.claims({ resourceId: row.tree.id }, row.destination)
    const liveAttempts = claims.filter(
      (claim) => claim.holderKind === 'attempt' && runLeaseState(claim.holderId) === 'held',
    )
    const observation = observe(row)
    if (liveAttempts.length || observation.processIds.length)
      throw new Error(
        `change tree has live claims: ${[
          ...liveAttempts.map((claim) => `attempt ${claim.holderId}`),
          ...observation.processIds.map((pid) => `process ${pid}`),
        ].join(', ')}`,
      )
    const childResult = teardownChangeTreeChildren({
      worktree: worktree(row),
      changeId: row.change.id,
    })
    if (!childResult.ok) throw new Error(`${childResult.step}: ${childResult.detail}`)
    if (!observation.landed) await archive(row)
    git(['worktree', 'remove', '-f', '-f', row.tree.path!], row.projectPath)
    if (row.tree.branch)
      removeBranch(row.projectPath, row.tree.branch, branchTip(row.projectPath, row.tree.branch))
    await service.writeResourceObservation(
      row.tree.id,
      {
        session: ownerSession,
        epoch: row.change.epoch,
        machine,
        observed: 'absent',
        desired: 'released',
      },
      row.destination,
    )
  } finally {
    await service.releaseLease(
      row.change.id,
      { session: ownerSession, epoch: row.change.epoch },
      row.destination,
    )
  }
}
