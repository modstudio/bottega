// concern: lifecycle reconciler machine adapter
/** Gathers local liveness and git facts for the hosted change-tree reconciler. */

import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { startBoundedSync } from '../../../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  LifecycleChangeRecord,
  LifecycleClaimRecord,
} from '../../../shared/lifecycle-contract.ts'
import { archiveBranchDisposal } from '../branch/branch-disposal.ts'
import { db, sessionId, tryWriteContention } from '../database/db.ts'
import { git, worktreeListPorcelainZ } from '../git/git-environment.ts'
import { type Project, projectsIncludingRetired } from '../project/project-read.ts'
import { resolvedWorktreeTool } from '../project/projects.ts'
import { listChangeTreeDatabases } from '../recipe/database-provision.ts'
import { loadTrackedRecipe } from '../recipe/recipe-loader.ts'
import { machineId } from '../record/machine-identity.ts'
import { RecordApiRequestError, recordApiClient } from '../record/record-api-client.ts'
import {
  ProjectRecordDestinationRefusal,
  requireProjectRecordDestination,
} from '../record/record-project-destination-client.ts'
import { DOCKER_EXECUTABLE } from '../resources/docker-executable.ts'
import { recipePortBlockLeases } from '../resources/resource-claims.ts'
import { observedChangeWorktree, observedChangeWorktrees } from '../worktree/worktree-inventory.ts'
import { branchTip, removeBranch } from '../worktree/worktree-remove.ts'
import type { Worktree } from '../worktree/worktree-types.ts'
import { unknownChangeTreeChildren } from './change-child-orphan-report.ts'
import {
  changeTreeComposeToken,
  changeTreeNameForToken,
  changeTreeToken,
} from './change-tree-child-name.ts'
import {
  type ChangeTreeRow,
  changeTreePathProjects,
  lockedChangeIds,
  lockedChangeWorktrees,
  matchesChangeSelector,
  projectChangeRows,
} from './change-tree-recorded-rows.ts'
import {
  type ChangeTreeTeardownPorts,
  LiveClaimRemovalError,
  removeChangeTreeDirectory,
  teardownChangeTree,
} from './change-tree-teardown.ts'
import { undoChangeTree } from './change-tree-undo.ts'
import { leasedChangeTreeReleaseResult } from './leased-change-tree-release-result.ts'
import { type LifecycleService, lifecycleService } from './lifecycle-service.ts'
import { type MayReleaseDecision, mayRelease, runTreeHolderDecision } from './may-release.ts'
import { reconcileMaintenance } from './reconcile-maintenance.ts'
import {
  type ReadTreeHolders,
  type ReconcilePassResult,
  type ReconcilerPorts,
  reconcileChangeTrees,
  type TreeHolderSnapshot,
} from './reconciler.ts'
import { recordTeardownKeep } from './reconciler-teardown-keep.ts'
import { observe, observesLandedBranch } from './reconciler-tree-observation.ts'
import { type NamedTreeRule, passesNamedTree, releaseHolders } from './run-tree-namers.ts'
import { parseChangeTreeLockReason } from './tree-identity.ts'
import { liveClaimsForTree } from './tree-liveness.ts'

type Destination = Parameters<LifecycleService['resources']>[1]
type Row = ChangeTreeRow

type OrphanReport = { changeId: string; changeKey: string; kind: string; reason: string }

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

const hasLocalComposeChild = (row: Pick<Row, 'tree' | 'children'>): boolean =>
  Boolean(
    row.children?.some((child) => child.kind === 'compose' && child.machine === row.tree.machine),
  )

function declaredChildInventory(): {
  compose: boolean
  databaseNames: string[]
  errors: string[]
} {
  let compose = false
  const databaseNames: string[] = []
  const errors: string[] = []
  for (const project of projectsIncludingRetired()) {
    if (project.retiredAt && !existsSync(project.path)) continue
    try {
      const tool = resolvedWorktreeTool(project)
      if (!tool?.recipePath) continue
      const loaded = loadTrackedRecipe(project.path, tool.recipePath, Boolean(tool.recipeInferred))
      if (!loaded.ok) throw new Error(loaded.errors.join('; '))
      if (!loaded.recipe) continue
      compose ||= Boolean(loaded.recipe.compose)
      const listed = listChangeTreeDatabases(loaded.recipe, project.path)
      databaseNames.push(...listed.names)
      errors.push(...listed.errors)
    } catch (cause) {
      errors.push(cause instanceof Error ? cause.message : String(cause))
    }
  }
  return { compose, databaseNames, errors }
}

function listedChangeComposeProjects(): { names: string[]; error: string | null } {
  let result: ReturnType<typeof startBoundedSync>
  try {
    result = startBoundedSync([DOCKER_EXECUTABLE, 'compose', 'ls', '--all', '--format', 'json'], {
      budget: 'docker-probe',
    })
  } catch {
    return { names: [], error: 'docker compose ls could not inventory change-tree projects' }
  }
  if (result.exitCode !== 0)
    return { names: [], error: 'docker compose ls could not inventory change-tree projects' }
  const text = result.stdout.trim()
  if (!text) return { names: [], error: null }
  try {
    const decoded = JSON.parse(text) as { Name?: string }[] | { Name?: string }
    const rows = Array.isArray(decoded) ? decoded : [decoded]
    return {
      names: rows.flatMap((row) =>
        row.Name && changeTreeComposeToken(row.Name) ? [row.Name] : [],
      ),
      error: null,
    }
  } catch {
    return { names: [], error: 'docker compose ls returned malformed JSON' }
  }
}

export function childOrphanReports(
  rows: readonly Pick<Row, 'tree' | 'children'>[],
  declared = declaredChildInventory(),
  inventory: {
    compose(): { names: string[]; error: string | null }
    ports(): { allocationKey: string; label: string }[]
  } = {
    compose: listedChangeComposeProjects,
    ports: () => recipePortBlockLeases(db()),
  },
): OrphanReport[] {
  const known = new Set(rows.map((row) => changeTreeToken(row.tree.id)))
  const composeDeclared = declared.compose || rows.some(hasLocalComposeChild)
  const compose = composeDeclared ? inventory.compose() : { names: [], error: null }
  const reports: OrphanReport[] = declared.errors.map((reason, index) => ({
    changeId: `inventory-${index}`,
    changeKey: 'change-child-inventory',
    kind: 'unknown',
    reason,
  }))
  if (compose.error)
    reports.push({
      changeId: 'inventory-compose',
      changeKey: 'change-child-inventory',
      kind: 'unknown',
      reason: compose.error,
    })
  for (const orphan of unknownChangeTreeChildren(known, {
    compose: compose.names,
    database: declared.databaseNames,
    ports: inventory.ports(),
  })) {
    reports.push({
      changeId: `unknown-${orphan.treeToken}`,
      changeKey: changeTreeNameForToken(orphan.treeToken),
      kind: `unknown-${orphan.kind}`,
      reason: `${orphan.kind} ${orphan.name} has no hosted tree row and was not deleted`,
    })
  }
  return reports
}

const leaseIsLive = (row: LifecycleChangeRecord) =>
  row.leaseUntil !== null && Date.parse(row.leaseUntil) >= Date.now()

export function reconcileLeaseDisposition(
  change: LifecycleChangeRecord,
  session: string,
): 'reuse' | 'take' | 'held' {
  if (!leaseIsLive(change)) return 'take'
  return change.ownerSession === session ? 'reuse' : 'held'
}

async function adoptClosedOrphan(input: {
  service: LifecycleService
  session: string
  machine: string
  change: LifecycleChangeRecord & { taskKey: string }
  found: ReturnType<typeof observedChangeWorktrees>[number]
  destination: Destination
}): Promise<OrphanReport | null> {
  const { change } = input
  const disposition = reconcileLeaseDisposition(change, input.session)
  const alreadyOwned = disposition === 'reuse'
  if (disposition === 'held')
    return {
      changeId: change.id,
      changeKey: change.taskKey,
      kind: 'keep',
      reason: 'leased by another session',
    }
  let epoch = change.epoch
  if (!alreadyOwned) {
    try {
      const lease = await input.service.takeLease(
        change.id,
        { session: input.session, machine: input.machine, ttlSeconds: 900 },
        input.destination,
      )
      epoch = lease.epoch
    } catch (cause) {
      if (!(cause instanceof RecordApiRequestError && cause.code === 'lifecycle_write_fenced'))
        throw cause
      return {
        changeId: change.id,
        changeKey: change.taskKey,
        kind: 'keep',
        reason: 'leased by another session',
      }
    }
  }
  try {
    await input.service.writeResourceIntent(
      change.id,
      {
        session: input.session,
        epoch,
        machine: input.machine,
        kind: 'tree',
        path: input.found.path,
        branch: input.found.branch,
        desired: 'released',
        observed: 'present',
      },
      input.destination,
    )
  } finally {
    if (!alreadyOwned)
      await input.service.releaseLease(
        change.id,
        { session: input.session, epoch },
        input.destination,
      )
  }
  return null
}

async function adoptProjectOrphans(input: {
  service: LifecycleService
  session: string
  machine: string
  selector?: string
  project: Project
  destination: Destination
}): Promise<OrphanReport[]> {
  const reports: OrphanReport[] = []
  const changes = await projectLifecycleChanges(
    input.service,
    input.project.recordId,
    input.destination,
  )
  const byId = new Map(changes.map((change) => [change.id, change]))
  const findings = observedChangeWorktrees(worktreeListPorcelainZ(input.project.path))
  for (const found of findings) {
    const owner = found.locked && parseChangeTreeLockReason(found.lockReason)
    if (!owner) continue
    const change = byId.get(owner.changeId)
    const selected =
      owner.changeId === input.selector || matchesChangeSelector(change, input.selector)
    if (!selected) continue
    if (!change) {
      reports.push({
        changeId: owner.changeId,
        changeKey: owner.changeId,
        kind: 'stop',
        reason: `unknown owner: locked worktree ${found.path} names no recorded change`,
      })
      continue
    }
    if (change.outcome === null || change.taskKey === null) continue
    const resources = await input.service.resources({ changeId: change.id }, input.destination)
    if (resources.some((resource) => resource.kind === 'tree')) continue
    const report = await adoptClosedOrphan({
      ...input,
      change: { ...change, taskKey: change.taskKey },
      found,
    })
    if (report) reports.push(report)
  }
  return reports
}

async function projectReconcileDestination(
  project: Project,
  client: ReturnType<typeof recordApiClient>,
): Promise<Destination | ProjectRecordDestinationRefusal> {
  try {
    return {
      destinationSpaceId: await requireProjectRecordDestination(
        project.name,
        project.settings,
        client,
        { refuseUndeclaredLocally: true },
      ),
    }
  } catch (error) {
    if (!(error instanceof ProjectRecordDestinationRefusal)) throw error
    return error
  }
}

async function adoptOrphanFindings(input: {
  service: LifecycleService
  session: string
  machine: string
  selector?: string
}): Promise<OrphanReport[]> {
  const reports: OrphanReport[] = []
  const client = recordApiClient()
  for (const project of projectsIncludingRetired()) {
    if (project.retiredAt && !existsSync(project.path)) continue
    const destination = await projectReconcileDestination(project, client)
    if (!(destination instanceof ProjectRecordDestinationRefusal))
      reports.push(...(await adoptProjectOrphans({ ...input, project, destination })))
  }
  return reports
}

async function changeRows(input: {
  projects?: Project[]
  selector?: string
  machine?: string
  selectedOnly?: boolean
  maintenance?: ReconcilePassResult['maintenance']
  onUnkeyed?: (change: LifecycleChangeRecord) => void
  onRefusal?: (project: Project, error: ProjectRecordDestinationRefusal) => void
}): Promise<Row[]> {
  const client = recordApiClient()
  const service = lifecycleService(client)
  const rows: Row[] = []
  for (const project of input.projects ?? projectsIncludingRetired()) {
    const destination = await projectReconcileDestination(project, client)
    if (destination instanceof ProjectRecordDestinationRefusal) {
      input.onRefusal?.(project, destination)
      if (input.maintenance && lockedChangeIds(project.path).length)
        input.maintenance.push({ project: project.name, kind: 'held', reason: destination.message })
      continue
    }
    rows.push(
      ...(await projectChangeRows({
        project,
        selector: input.selector,
        machine: input.machine,
        selectedOnly: input.selectedOnly ?? false,
        onUnkeyed: input.onUnkeyed,
        service,
        destination,
      })),
    )
  }
  return rows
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

async function archive(row: Row): Promise<{ branch: string; archiveRef: string }> {
  if (!row.tree.branch) throw new Error('cannot archive a tree without a branch')
  const tip = branchTip(row.projectPath, row.tree.branch)
  if (!tip) throw new Error(`cannot archive missing branch ${row.tree.branch}`)
  const archived = archiveBranchDisposal({
    projectName: row.projectName,
    branch: row.tree.branch,
    tip,
    taskKey: row.change.taskKey,
    reason: 'change-release',
    note: `change-tree release ${row.change.id}`,
  })
  return { branch: archived.branch, archiveRef: archived.archiveRef }
}

type RowLease = { row: Row; taken: boolean }

async function recordReleasedDesire(
  row: Row,
  service: LifecycleService,
  ownerSession: string,
  machine: string,
): Promise<Row> {
  if (row.tree.desired === 'released') return row
  const tree = await service.writeResourceObservation(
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
  return { ...row, tree }
}

async function prepareRequestedRelease(input: {
  row: Row
  service: LifecycleService
  ownerSession: string
  machine: string
  initialHolders: TreeHolderSnapshot
  authority: NamedTreeRule
  reports: ReconcilePassResult['reports']
}): Promise<Row | undefined> {
  const { row, authority, initialHolders } = input
  const landed = Boolean(row.tree.path && authority === 'landed' && observesLandedBranch(row))
  const decision = runTreeHolderDecision(
    releaseHolders(
      row.tree.path ? initialHolders(row.tree.path) : [],
      passesNamedTree(authority, landed),
    ),
  )
  if (decision?.kind !== 'keep' && decision?.kind !== 'stop')
    return recordReleasedDesire(row, input.service, input.ownerSession, input.machine)
  input.reports.push({
    changeId: row.change.id,
    changeKey: row.change.taskKey,
    kind: decision.kind,
    reason: decision.reason,
    remedy: decision.remedy,
  })
}

async function acquireRowLease(input: {
  row: Row
  service: LifecycleService
  session: string
  machine: string
}): Promise<RowLease | null> {
  const disposition = reconcileLeaseDisposition(input.row.change, input.session)
  const alreadyOwned = disposition === 'reuse'
  if (disposition === 'held') return null
  let epoch = input.row.change.epoch
  let leaseUntil = input.row.change.leaseUntil
  if (!alreadyOwned) {
    try {
      const lease = await input.service.takeLease(
        input.row.change.id,
        {
          session: input.session,
          machine: input.machine,
          ttlSeconds: 900,
        },
        input.row.destination,
      )
      epoch = lease.epoch
      leaseUntil = lease.leaseUntil
    } catch (cause) {
      if (cause instanceof RecordApiRequestError && cause.code === 'lifecycle_write_fenced')
        return null
      throw cause
    }
  }
  const tree = await input.service.writeResourceObservation(
    input.row.tree.id,
    {
      session: input.session,
      epoch,
      machine: input.machine,
      observed: input.row.tree.observed,
    },
    input.row.destination,
  )
  return {
    taken: !alreadyOwned,
    row: {
      ...input.row,
      change: {
        ...input.row.change,
        ownerSession: input.session,
        ownerMachine: input.machine,
        epoch,
        leaseUntil,
      },
      tree,
    },
  }
}

const REMOVAL_HOLDS = [
  'live-claim',
  'live-run',
  'cursor-names-tree',
  'issue-lease',
  'ownership-unknown',
]

export function assertPlainRemovalHasNoLiveClaim(decision: MayReleaseDecision): void {
  if ('cause' in decision && REMOVAL_HOLDS.includes(decision.cause))
    throw new LiveClaimRemovalError(`${decision.reason}; ${decision.remedy}`)
}

export async function guardedPlainRemoval(input: {
  freshDecision(): Promise<MayReleaseDecision>
  remove(): Awaited<ReturnType<ChangeTreeTeardownPorts['removePlain']>>
}): ReturnType<ChangeTreeTeardownPorts['removePlain']> {
  assertPlainRemovalHasNoLiveClaim(await input.freshDecision())
  return input.remove()
}

export function reclaimChangeTreeRefusal(input: {
  treeMachine: string
  machine: string
  decision?: MayReleaseDecision
}): string | null {
  if (input.treeMachine !== input.machine)
    return `change tree belongs to machine ${input.treeMachine}, not ${input.machine}`
  if (input.decision?.kind === 'keep' && input.decision.cause === 'live-claim')
    return input.decision.reason
  return null
}

function changeTreeTeardownPorts(input: {
  row: Row
  service: LifecycleService
  machine: string
  ownerSession: string
  refreshDecision(): ReturnType<ChangeTreeTeardownPorts['refreshDecision']>
  overrides?: Partial<Pick<ChangeTreeTeardownPorts, 'unlock' | 'removePlain' | 'recordKeep'>>
}): ChangeTreeTeardownPorts {
  const tip = input.row.tree.branch ? branchTip(input.row.projectPath, input.row.tree.branch) : null
  const reason = `${PLATFORM_SLUG} ${input.row.change.id} e${input.row.change.epoch}`
  const relock = async () => {
    const current = observedChangeWorktree(
      worktreeListPorcelainZ(input.row.projectPath),
      input.row.tree.path!,
    )
    if (current?.locked && current.lockReason === reason) return
    git(['worktree', 'lock', '--reason', reason, input.row.tree.path!], input.row.projectPath)
  }
  return {
    teardownChildren: async () => {
      const children = (
        input.service.resources
          ? await input.service.resources({ changeId: input.row.change.id }, input.row.destination)
          : []
      ).filter((resource) => resource.parentId === input.row.tree.id)
      await input.service.writeResourceObservation(
        input.row.tree.id,
        {
          session: input.ownerSession,
          epoch: input.row.change.epoch,
          machine: input.machine,
          observed: 'unknown',
          desired: 'released',
        },
        input.row.destination,
      )
      await undoChangeTree({
        children,
        worktree: worktree(input.row),
        changeId: input.row.change.id,
        projectRoot: input.row.projectPath,
        treeId: input.row.tree.id,
        runRecipe: true,
        observe: async (child) => {
          await input.service.writeResourceObservation(
            child.id,
            {
              session: input.ownerSession,
              epoch: input.row.change.epoch,
              machine: input.machine,
              observed: 'absent',
              desired: 'released',
            },
            input.row.destination,
          )
        },
      })
    },
    archiveBranch: () => archive(input.row),
    refreshDecision: input.refreshDecision,
    unlock:
      input.overrides?.unlock ??
      (async () => {
        git(['worktree', 'unlock', input.row.tree.path!], input.row.projectPath)
      }),
    relock,
    removePlain:
      input.overrides?.removePlain ??
      (async () =>
        guardedPlainRemoval({
          freshDecision: async () => (await input.refreshDecision()).decision,
          remove: () =>
            removeChangeTreeDirectory(input.row.projectPath, input.row.tree.path!, 'refuse', true),
        })),
    recordKeep:
      input.overrides?.recordKeep ?? ((message) => recordTeardownKeep({ ...input, message })),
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
          desired: 'released',
        },
        input.row.destination,
      )
    },
  }
}

export function teardownRecordedChangeTree(input: {
  row: Row
  decision: Extract<MayReleaseDecision, { kind: 'release' | 'archive-then-release' }>
  service: LifecycleService
  machine: string
  ownerSession: string
  readTreeHolders: ReadTreeHolders
  authority: NamedTreeRule
}) {
  const freshDecision = async () => {
    const claims = await input.service.claims(
      { resourceId: input.row.tree.id },
      input.row.destination,
    )
    const fresh = observe(input.row)
    const liveness = await liveClaimsForTree({
      claims,
      processIds: fresh.processIds,
    })
    const holders = await input.readTreeHolders()
    const decision = mayRelease({
      tree: input.row.tree,
      changeEpoch: input.row.change.epoch,
      changeKey: input.row.change.taskKey,
      machine: input.machine,
      liveClaims: liveness.liveClaims,
      runTreeHolders: releaseHolders(
        input.row.tree.path ? holders(input.row.tree.path) : [],
        passesNamedTree(input.authority, fresh.landed),
      ),
      observation: fresh,
    })
    return { decision, observation: fresh }
  }
  return teardownChangeTree({
    decision: input.decision,
    treeObserved: input.row.tree.observed,
    ports: changeTreeTeardownPorts({ ...input, refreshDecision: freshDecision }),
  })
}

function machineReconcilerPorts(input: {
  rows: Row[]
  service: LifecycleService
  machine: string
  ownerSession: string
  readTreeHolders: ReadTreeHolders
  initialHolders: TreeHolderSnapshot
  authority: NamedTreeRule
}): ReconcilerPorts {
  const byResource = new Map(input.rows.map((row) => [row.tree.id, row]))
  return {
    runTreeHolders: (path, landed) =>
      releaseHolders(input.initialHolders(path), passesNamedTree(input.authority, landed)),
    listTrees: async () => input.rows,
    listClaims: async (resourceId) => {
      const row = byResource.get(resourceId)!
      return input.service.claims({ resourceId }, row.destination)
    },
    clearClaim: async (claim: LifecycleClaimRecord) => {
      const row = byResource.get(claim.resourceId)!
      await input.service.clearClaim(claim.id, { machine: input.machine }, row.destination)
    },
    observe: async (row) => observe(row as Row),
    teardown: async (candidate, decision) =>
      teardownRecordedChangeTree({
        row: candidate as Row,
        decision,
        service: input.service,
        machine: input.machine,
        ownerSession: input.ownerSession,
        readTreeHolders: input.readTreeHolders,
        authority: input.authority,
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

export async function reconcileMachineChangeTrees(input: {
  selector?: string
  readTreeHolders: ReadTreeHolders
}): Promise<ReconcilePassResult> {
  const started = performance.now()
  const { selector, readTreeHolders } = input
  const initialHolders = await readTreeHolders()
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
  const maintenance = reconcileMaintenance()
  orphanReports.push(...childOrphanReports(await changeRows({ machine, maintenance })))
  const leases: RowLease[] = []
  const preparedRows: (Row | undefined)[] = []
  const initialReports: ReconcilePassResult['reports'] = orphanReports
  const context = {
    service,
    machine,
    ownerSession,
    initialHolders,
    authority: 'hold',
  } as const
  const onUnkeyed = (change: LifecycleChangeRecord) =>
    initialReports.push({
      changeId: change.id,
      changeKey: `flow ${change.number}`,
      kind: 'keep',
      reason: 'has no task; kept for the flow engine',
    })
  for (const row of await changeRows({ selector, machine, selectedOnly: true, onUnkeyed })) {
    try {
      const lease = await acquireRowLease({
        row,
        service,
        session: ownerSession,
        machine,
      })
      if (!lease) {
        initialReports.push({
          changeId: row.change.id,
          changeKey: row.change.taskKey,
          kind: 'keep',
          reason: 'leased by another session',
          remedy: `${PLATFORM_SLUG} change reconcile ${row.change.taskKey}`,
        })
        continue
      }
      leases.push(lease)
      preparedRows.push(
        lease.row.change.outcome === null
          ? lease.row
          : await prepareRequestedRelease({ ...context, row: lease.row, reports: initialReports }),
      )
    } catch (cause) {
      initialReports.push({
        changeId: row.change.id,
        changeKey: row.change.taskKey,
        kind: 'stop',
        reason: cause instanceof Error ? cause.message : String(cause),
        remedy: `${PLATFORM_SLUG} change reconcile ${row.change.taskKey}`,
      })
    }
  }
  try {
    const result = await reconcileChangeTrees({
      machine,
      startedAt: started,
      initialReports,
      maintenance,
      ports: machineReconcilerPorts({
        ...context,
        readTreeHolders,
        rows: preparedRows.filter((row) => row !== undefined),
      }),
    })
    return result
  } finally {
    for (const lease of leases)
      if (lease.taken)
        await service.releaseLease(
          lease.row.change.id,
          { session: ownerSession, epoch: lease.row.change.epoch },
          lease.row.destination,
        )
  }
}

async function releaseRowLease(input: {
  lease: RowLease
  service: LifecycleService
  session: string
}): Promise<void> {
  if (!input.lease.taken) return
  await input.service.releaseLease(
    input.lease.row.change.id,
    { session: input.session, epoch: input.lease.row.change.epoch },
    input.lease.row.destination,
  )
}

async function changeRowsAtPath(path: string): Promise<Row[]> {
  const absolute = resolve(path)
  const rows = await changeRows(changeTreePathProjects(projectsIncludingRetired(), absolute))
  return rows.filter((row) => row.tree.path && resolve(row.tree.path) === absolute)
}

export async function releaseChangeTreeByPath(input: {
  path: string
  holderId?: string
  authority: NamedTreeRule
  readTreeHolders: ReadTreeHolders
}): Promise<{ matched: false } | { matched: true; result: ReconcilePassResult }> {
  const candidates = await changeRowsAtPath(input.path)
  if (candidates.length === 0) return { matched: false }
  if (candidates.length !== 1) throw new Error(`more than one change tree records ${input.path}`)
  const service = lifecycleService(recordApiClient())
  const ownerSession = sessionId()
  if (!ownerSession) throw new Error('change tree release requires an active session identity')
  const machine = machineId()
  const candidate = candidates[0]!
  const lease = await acquireRowLease({
    row: candidate,
    service,
    session: ownerSession,
    machine,
  })
  if (!lease) {
    return {
      matched: true,
      result: leasedChangeTreeReleaseResult(candidate.change),
    }
  }
  try {
    const context = {
      service,
      machine,
      ownerSession,
      initialHolders: await input.readTreeHolders(),
      authority: input.authority,
    }
    const initialReports: ReconcilePassResult['reports'] = []
    const row = await prepareRequestedRelease({
      ...context,
      row: lease.row,
      reports: initialReports,
    })
    if (row && input.holderId) {
      const claims = await service.claims({ resourceId: row.tree.id }, row.destination)
      for (const claim of claims)
        if (claim.holderKind === 'attempt' && claim.holderId === input.holderId)
          await service.clearClaim(claim.id, { machine }, row.destination)
    }
    const result = await reconcileChangeTrees({
      machine,
      initialReports,
      ports: machineReconcilerPorts({
        ...context,
        rows: row ? [row] : [],
        readTreeHolders: input.readTreeHolders,
      }),
    })
    return { matched: true, result }
  } finally {
    await releaseRowLease({ lease, service, session: ownerSession })
  }
}

export async function isChangeTreePath(path: string): Promise<boolean> {
  return (await changeRowsAtPath(path)).length > 0
}

async function forcedReclaimDecision(
  row: Row,
  service: LifecycleService,
  machine: string,
  holders: TreeHolderSnapshot,
) {
  const claims = await service.claims({ resourceId: row.tree.id }, row.destination)
  const observation = observe(row)
  const liveness = await liveClaimsForTree({
    claims,
    processIds: observation.processIds,
  })
  const decision = mayRelease({
    tree: row.tree,
    changeEpoch: row.change.epoch,
    changeKey: row.change.taskKey,
    machine,
    liveClaims: liveness.liveClaims,
    runTreeHolders: releaseHolders(row.tree.path ? holders(row.tree.path) : [], true),
    observation: { ...observation, dirty: [] },
  })
  return {
    decision:
      decision.kind === 'release' && observation.present && !observation.landed
        ? ({ kind: 'archive-then-release' } as const)
        : decision,
    observation,
  }
}

export async function executeForcedReclaim(input: {
  row: Row
  service: LifecycleService
  machine: string
  ownerSession: string
  readTreeHolders: ReadTreeHolders
}): Promise<string | undefined> {
  const initial = await forcedReclaimDecision(
    { ...input.row, tree: { ...input.row.tree, desired: 'released' } },
    input.service,
    input.machine,
    await input.readTreeHolders(),
  )
  const liveRefusal = reclaimChangeTreeRefusal({
    treeMachine: input.row.tree.machine,
    machine: input.machine,
    decision: initial.decision,
  })
  if (liveRefusal) throw new LiveClaimRemovalError(liveRefusal)
  if (initial.decision.kind !== 'release' && initial.decision.kind !== 'archive-then-release')
    throw new Error(`${initial.decision.reason}; ${initial.decision.remedy}`)
  const row = await recordReleasedDesire(
    input.row,
    input.service,
    input.ownerSession,
    input.machine,
  )
  const forceDecision = async () =>
    forcedReclaimDecision(row, input.service, input.machine, await input.readTreeHolders())
  const result = await teardownChangeTree({
    decision: initial.decision,
    treeObserved: row.tree.observed,
    ports: changeTreeTeardownPorts({
      ...input,
      row,
      refreshDecision: forceDecision,
      overrides: {
        unlock: async () => {},
        removePlain: async () => {
          const fresh = await forceDecision()
          assertPlainRemovalHasNoLiveClaim(fresh.decision)
          return removeChangeTreeDirectory(
            input.row.projectPath,
            input.row.tree.path!,
            'override',
            false,
          )
        },
      },
    }),
  })
  if (result.kind === 'released') return result.message
  const detail = 'decision' in result ? result.decision : result.message
  throw new Error(
    typeof detail === 'string' ? detail : 'reason' in detail ? detail.reason : detail.kind,
  )
}

export async function reclaimMachineChangeTree(
  selector: string,
  readTreeHolders: ReadTreeHolders,
): Promise<string | undefined> {
  const refused: { project: Project; error: ProjectRecordDestinationRefusal }[] = []
  const rows = await changeRows({
    selector,
    onRefusal: (project, error) => refused.push({ project, error }),
  })
  const candidate = rows[0]
  if (!candidate) {
    const locked = refused.find(({ project }) => lockedChangeWorktrees(project.path).length)
    if (locked)
      throw new ProjectRecordDestinationRefusal(
        `no change tree matches ${selector} among projects that could be read. ` +
          `Could not read ${locked.project.name}. ${locked.error.message}`,
      )
    throw new Error(`no change tree matches ${selector}`)
  }
  if (rows.length > 1)
    throw new Error(`more than one change tree matches ${selector}; pass its change id`)
  const machine = machineId()
  const ownerRefusal = reclaimChangeTreeRefusal({ treeMachine: candidate.tree.machine, machine })
  if (ownerRefusal) throw new Error(ownerRefusal)
  const service = lifecycleService(recordApiClient())
  const ownerSession = sessionId()
  if (!ownerSession) throw new Error('change tree reclaim requires an active session identity')
  const lease = await acquireRowLease({
    row: candidate,
    service,
    session: ownerSession,
    machine,
  })
  if (!lease)
    throw new Error(
      `change ${candidate.change.taskKey} is leased by another session; ${PLATFORM_SLUG} change reconcile ${candidate.change.taskKey}`,
    )
  try {
    return await executeForcedReclaim({
      row: lease.row,
      service,
      machine,
      ownerSession,
      readTreeHolders,
    })
  } finally {
    await releaseRowLease({ lease, service, session: ownerSession })
  }
}
