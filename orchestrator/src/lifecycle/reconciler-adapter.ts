// concern: lifecycle reconciler machine adapter
/** Gathers local liveness and git facts for the hosted change-tree reconciler. */

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { startBoundedSync } from '../../../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { prepareCacheDirectory } from '../../../shared/state-directory.ts'
import type {
  LifecycleChangeRecord,
  LifecycleClaimRecord,
  LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import { archiveBranchDisposal } from '../branch/branch-disposal.ts'
import { db, sessionId, tryWriteContention } from '../database/db.ts'
import { git, gitRaw, gitResult, worktreeListPorcelainZ } from '../git/git-environment.ts'
import { isAncestorOrThrow } from '../lineage/lineage-git.ts'
import { projects } from '../project/project-read.ts'
import { withWorktreeCreateLock } from '../project/project-lock.ts'
import { resolvedWorktreeTool } from '../project/projects.ts'
import { listChangeTreeDatabases } from '../recipe/database-provision.ts'
import { loadTrackedRecipe } from '../recipe/recipe-loader.ts'
import { prepareKey, reclaimPrepareCache } from '../recipe/prepare-cache.ts'
import { machineId } from '../record/machine-identity.ts'
import { RecordApiRequestError, recordApiClient } from '../record/record-api-client.ts'
import { requireProjectRecordDestination } from '../record/record-project-destination-client.ts'
import { DOCKER_EXECUTABLE } from '../resources/docker-executable.ts'
import { processTableSnapshot, processWorkingDirectories } from '../resources/process-inventory.ts'
import { recipePortBlockLeases } from '../resources/resource-claims.ts'
import { ancestorChain } from '../resources/session-process-anchoring.ts'
import { observedChangeWorktree, observedChangeWorktrees } from '../worktree/worktree-create.ts'
import {
  branchTip,
  removeBranch,
  teardownChangeTreeChildren,
  unmergedBranch,
} from '../worktree/worktree-remove.ts'
import type { Worktree } from '../worktree/worktree-types.ts'
import { unknownChangeTreeChildren } from './change-child-orphan-report.ts'
import {
  changeTreeComposeToken,
  changeTreeNameForToken,
  changeTreeToken,
} from './change-tree-child-name.ts'
import {
  type ChangeTreeTeardownPorts,
  LiveClaimRemovalError,
  teardownChangeTree,
  teardownHostedChangeTreeChildren,
} from './change-tree-teardown.ts'
import { type LifecycleService, lifecycleService } from './lifecycle-service.ts'
import { type MayReleaseDecision, mayRelease, type ReleaseObservation } from './may-release.ts'
import { type ReconcilerPorts, reconcileChangeTrees } from './reconciler.ts'
import { parseChangeTreeLockReason } from './tree-identity.ts'
import { liveClaimsForTree } from './tree-liveness.ts'

type Destination = Parameters<LifecycleService['resources']>[1]
type Row = Awaited<ReturnType<ReconcilerPorts['listTrees']>>[number] & {
  projectName: string
  projectPath: string
  landingBranch: string
  destination: Destination
  children?: LifecycleResourceRecord[]
}

const changeTreeProjects = <T>(active: readonly T[], retired: readonly T[]): T[] => [
  ...active,
  ...retired,
]

const allProjects = () => changeTreeProjects(projects(), projects({ retired: true }))

type OrphanReport = { changeId: string; changeKey: string; kind: string; reason: string }

function livePrepareKeys(): { keys: Map<string, Set<string>>; error: string | null } {
  const rows = db()
    .query(
      `SELECT p.name project_name,r.recipe_snapshot
       FROM run r JOIN project p ON p.record_id=r.project_record_id
       WHERE r.recipe_snapshot IS NOT NULL AND COALESCE(r.resource_teardown,'pending')<>'done'`,
    )
    .all() as { project_name: string; recipe_snapshot: string }[]
  const keys = new Map<string, Set<string>>()
  for (const row of rows) {
    try {
      const key = (JSON.parse(row.recipe_snapshot) as { prepareKey?: unknown }).prepareKey
      if (typeof key !== 'string') continue
      const projectKeys = keys.get(row.project_name) ?? new Set<string>()
      projectKeys.add(key)
      keys.set(row.project_name, projectKeys)
    } catch (cause) {
      return {
        keys,
        error: `live recipe snapshot for ${row.project_name} is malformed: ${cause instanceof Error ? cause.message : String(cause)}`,
      }
    }
  }
  return { keys, error: null }
}

export function prepareCacheReclamationReports(input: {
  projects: ReturnType<typeof allProjects>
  liveKeys: ReadonlyMap<string, ReadonlySet<string>>
  env: NodeJS.ProcessEnv
  platform: NodeJS.Platform
  arch: string
  liveSnapshotError?: string | null
}): OrphanReport[] {
  const reports: OrphanReport[] = []
  for (const project of input.projects) {
    const tool = resolvedWorktreeTool(project)
    if (!tool?.recipePath) continue
    try {
      const loaded = loadTrackedRecipe(project.path, tool.recipePath)
      if (!loaded.ok) throw new Error(loaded.errors.join('; '))
      const cached = (loaded.recipe?.provision ?? []).filter(
        (entry) => entry.prepareCache === 'php-docker',
      )
      if (!cached.length) continue
      if (input.liveSnapshotError) throw new Error(input.liveSnapshotError)
      const lockfiles = [...new Set(cached.map((entry) => entry.lockfile!))].sort()
      const currentKey = prepareKey(
        lockfiles.map((path) => ({ path, contents: readFileSync(resolve(project.path, path)) })),
        input.platform,
        input.arch,
      )
      const result = withWorktreeCreateLock(project.path, () =>
        reclaimPrepareCache({
          directory: prepareCacheDirectory(input.env, project.name),
          currentKey,
          liveKeys: input.liveKeys.get(project.name) ?? new Set(),
        }),
      )
      reports.push({
        changeId: `prepare-${project.recordId}`,
        changeKey: project.name,
        kind: 'prepare-reclaim',
        reason: `removed ${result.removed.length ? result.removed.join(', ') : 'nothing'} in ${result.durationMs.toFixed(1)}ms`,
      })
    } catch (cause) {
      reports.push({
        changeId: `prepare-${project.recordId}`,
        changeKey: project.name,
        kind: 'unknown',
        reason: `prepare cache was not reclaimed: ${cause instanceof Error ? cause.message : String(cause)}`,
      })
    }
  }
  return reports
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
  for (const project of allProjects()) {
    if (!project.settings.worktree?.create_through_change) continue
    const tool = resolvedWorktreeTool(project)
    if (!tool?.recipePath) continue
    try {
      const loaded = loadTrackedRecipe(project.path, tool.recipePath)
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

export function matchesChangeSelector(
  change: Pick<LifecycleChangeRecord, 'id' | 'taskKey'> | undefined,
  selector: string | undefined,
): boolean {
  return !selector || change?.id === selector || change?.taskKey === selector
}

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

async function adoptClosedOrphan(input: {
  service: LifecycleService
  session: string
  machine: string
  change: LifecycleChangeRecord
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
    if (change.outcome === null) continue
    const resources = await input.service.resources({ changeId: change.id }, input.destination)
    if (resources.some((resource) => resource.kind === 'tree')) continue
    const report = await adoptClosedOrphan({ ...input, change, found })
    if (report) reports.push(report)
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

export function selectedChangeTreeRow(input: {
  change: LifecycleChangeRecord
  tree: Row['tree']
  machine: string
}): boolean {
  return (
    input.tree.machine === input.machine &&
    (input.tree.desired === 'released' || input.change.outcome !== null)
  )
}

export async function projectChangeRows(input: {
  project: ReturnType<typeof allProjects>[number]
  selector: string | undefined
  machine?: string
  selectedOnly: boolean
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
      if (!matchesChangeSelector(change, input.selector)) continue
      const resources = await input.service.resources({ changeId: change.id }, input.destination)
      const tree = resources.find((item) => item.kind === 'tree')
      if (!tree) continue
      if (input.selectedOnly && !selectedChangeTreeRow({ change, tree, machine: input.machine! }))
        continue
      rows.push({
        change,
        tree,
        projectName: input.project.name,
        projectPath: input.project.path,
        landingBranch: input.project.settings.trunk ?? 'main',
        destination: input.destination,
        children: resources.filter((item) => item.parentId === tree.id),
      })
    }
    after = page.nextCursor ?? undefined
  } while (after)
  return rows
}

async function changeRows(input: {
  selector?: string
  machine?: string
  selectedOnly?: boolean
}): Promise<Row[]> {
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
      ...(await projectChangeRows({
        project,
        selector: input.selector,
        machine: input.machine,
        selectedOnly: input.selectedOnly ?? false,
        service,
        destination,
      })),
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

type RowLease = { row: Row; taken: boolean }

async function acquireRowLease(input: {
  row: Row
  service: LifecycleService
  session: string
  machine: string
  releaseDesired: boolean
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
      desired: input.releaseDesired ? 'released' : input.row.tree.desired,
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

export function assertPlainRemovalHasNoLiveClaim(decision: MayReleaseDecision): void {
  if (decision.kind === 'keep' && decision.cause === 'live-claim')
    throw new LiveClaimRemovalError(decision.reason)
}

export async function guardedPlainRemoval(input: {
  freshDecision(): Promise<MayReleaseDecision>
  remove(): { ok: true } | { ok: false; message: string }
}): Promise<{ ok: true } | { ok: false; message: string }> {
  assertPlainRemovalHasNoLiveClaim(await input.freshDecision())
  return input.remove()
}

export function keepAttemptNumber(
  changeAttempt: number,
  attempts: readonly { stage: string; attempt: number; status: string }[],
): number {
  const clean = attempts.find(
    (attempt) => attempt.stage === 'clean' && attempt.attempt === changeAttempt,
  )
  return clean && ['done', 'failed', 'skipped', 'compensated'].includes(clean.status)
    ? changeAttempt + 1
    : changeAttempt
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

async function recordTeardownKeep(input: {
  row: Row
  service: LifecycleService
  ownerSession: string
  message: string
}): Promise<void> {
  const attempts = await input.service.attempts(
    { changeId: input.row.change.id },
    input.row.destination,
  )
  const written = await input.service.writeAttempt(
    input.row.change.id,
    {
      session: input.ownerSession,
      epoch: input.row.change.epoch,
      stage: 'clean',
      attempt: keepAttemptNumber(input.row.change.attempt, attempts),
      status: 'waiting',
      error: input.message,
      remedy: `commit the files, or run ${PLATFORM_SLUG} tree reclaim ${input.row.change.taskKey}`,
    },
    input.row.destination,
  )
  if (!written) {
    const error = new Error('lifecycle keep attempt write was fenced or refused')
    ;(error as Error & { code: string }).code = 'lifecycle_write_fenced'
    throw error
  }
}

function changeTreeTeardownPorts(input: {
  row: Row
  service: LifecycleService
  machine: string
  ownerSession: string
  refreshDecision(): ReturnType<ChangeTreeTeardownPorts['refreshDecision']>
  overrides?: Pick<ChangeTreeTeardownPorts, 'unlock' | 'removePlain' | 'recordKeep'>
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
      const result = children.length
        ? await teardownHostedChangeTreeChildren({
            children,
            projectRoot: input.row.projectPath,
            treeId: input.row.tree.id,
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
        : teardownChangeTreeChildren({
            worktree: worktree(input.row),
            changeId: input.row.change.id,
            treeId: input.row.tree.id,
          })
      if (!result.ok) {
        const child =
          'child' in result
            ? (result.child as LifecycleResourceRecord)
            : children.find((resource) => resource.observed !== 'absent')
        throw new Error(
          `keep(child ${child?.kind ?? 'unknown'} ${child?.name ?? '(unnamed)'}: ${result.step}: ${result.detail}); retry ${PLATFORM_SLUG} change reconcile`,
        )
      }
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
          remove: () => {
            const removed = gitResult(
              ['worktree', 'remove', input.row.tree.path!],
              input.row.projectPath,
            )
            return removed.ok ? { ok: true } : { ok: false, message: removed.stderr }
          },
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

function teardownRecordedChangeTree(input: {
  row: Row
  decision: Extract<MayReleaseDecision, { kind: 'release' | 'archive-then-release' }>
  observation: ReleaseObservation
  service: LifecycleService
  machine: string
  ownerSession: string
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
    const decision = mayRelease({
      tree: input.row.tree,
      changeEpoch: input.row.change.epoch,
      changeKey: input.row.change.taskKey,
      machine: input.machine,
      liveClaims: liveness.liveClaims,
      observation: fresh,
    })
    return { decision, observation: fresh }
  }
  return teardownChangeTree({
    decision: input.decision,
    ports: changeTreeTeardownPorts({ ...input, refreshDecision: freshDecision }),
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
  const livePrepare = livePrepareKeys()
  orphanReports.push(
    ...prepareCacheReclamationReports({
      projects: allProjects(),
      liveKeys: livePrepare.keys,
      liveSnapshotError: livePrepare.error,
      env: process.env,
      platform: process.platform,
      arch: process.arch,
    }),
  )
  orphanReports.push(...childOrphanReports(await changeRows({ machine })))
  const leases: RowLease[] = []
  const initialReports: import('./reconciler.ts').ReconcilePassResult['reports'] = orphanReports
  for (const row of await changeRows({ selector, machine, selectedOnly: true })) {
    try {
      const lease = await acquireRowLease({
        row,
        service,
        session: ownerSession,
        machine,
        releaseDesired: row.change.outcome !== null,
      })
      if (lease) leases.push(lease)
      else
        initialReports.push({
          changeId: row.change.id,
          changeKey: row.change.taskKey,
          kind: 'keep',
          reason: 'leased by another session',
          remedy: `${PLATFORM_SLUG} change reconcile ${row.change.taskKey}`,
        })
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
      ports: machineReconcilerPorts({
        rows: leases.map((lease) => lease.row),
        service,
        machine,
        ownerSession,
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

async function requireRowLease(input: {
  row: Row
  service: LifecycleService
  session: string
  machine: string
  releaseDesired: boolean
}): Promise<RowLease> {
  const lease = await acquireRowLease(input)
  if (!lease) {
    throw new Error(
      `change ${input.row.change.taskKey} is leased by another session; ${PLATFORM_SLUG} change reconcile ${input.row.change.taskKey}`,
    )
  }
  return lease
}

export function leasedChangeTreeReleaseResult(
  change: Pick<LifecycleChangeRecord, 'id' | 'taskKey'>,
): import('./reconciler.ts').ReconcilePassResult {
  return {
    durationMs: 0,
    cwdScanMs: 0,
    outcomes: { keep: 1 },
    reports: [
      {
        changeId: change.id,
        changeKey: change.taskKey,
        kind: 'keep',
        reason: 'leased by another session',
        remedy: `${PLATFORM_SLUG} change reconcile ${change.taskKey}`,
      },
    ],
  }
}

export async function releaseChangeTreeByPath(input: {
  path: string
  holderId?: string
}): Promise<
  { matched: false } | { matched: true; result: import('./reconciler.ts').ReconcilePassResult }
> {
  const candidates = (await changeRows({})).filter(
    (row) => row.tree.path && resolve(row.tree.path) === resolve(input.path),
  )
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
    releaseDesired: true,
  })
  if (!lease) {
    return {
      matched: true,
      result: leasedChangeTreeReleaseResult(candidate.change),
    }
  }
  const row = lease.row
  try {
    if (input.holderId) {
      const claims = await service.claims({ resourceId: row.tree.id }, row.destination)
      for (const claim of claims)
        if (claim.holderKind === 'attempt' && claim.holderId === input.holderId)
          await service.clearClaim(claim.id, { machine }, row.destination)
    }
  } finally {
    await releaseRowLease({ lease, service, session: ownerSession })
  }
  return { matched: true, result: await reconcileMachineChangeTrees(row.change.id) }
}

export async function isChangeTreePath(path: string): Promise<boolean> {
  return (await changeRows({})).some(
    (row) => row.tree.path && resolve(row.tree.path) === resolve(path),
  )
}

async function forcedReclaimDecision(row: Row, service: LifecycleService, machine: string) {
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

function requireSingleReclaimRow(rows: Row[], selector: string): Row {
  if (rows.length === 1) return rows[0]!
  throw new Error(
    rows.length === 0
      ? `no change tree matches ${selector}`
      : `more than one change tree matches ${selector}; pass its change id`,
  )
}

export async function executeForcedReclaim(input: {
  row: Row
  service: LifecycleService
  machine: string
  ownerSession: string
}): Promise<void> {
  const forceDecision = () => forcedReclaimDecision(input.row, input.service, input.machine)
  const initial = await forceDecision()
  const liveRefusal = reclaimChangeTreeRefusal({
    treeMachine: input.row.tree.machine,
    machine: input.machine,
    decision: initial.decision,
  })
  if (liveRefusal) throw new LiveClaimRemovalError(liveRefusal)
  if (initial.decision.kind !== 'release' && initial.decision.kind !== 'archive-then-release')
    throw new Error('reason' in initial.decision ? initial.decision.reason : 'reclaim refused')
  const result = await teardownChangeTree({
    decision: initial.decision,
    ports: changeTreeTeardownPorts({
      ...input,
      refreshDecision: forceDecision,
      overrides: {
        unlock: async () => {},
        removePlain: async () => {
          const fresh = await forceDecision()
          assertPlainRemovalHasNoLiveClaim(fresh.decision)
          git(['worktree', 'remove', '-f', '-f', input.row.tree.path!], input.row.projectPath)
          return { ok: true }
        },
        recordKeep: async (message) => {
          throw new Error(message)
        },
      },
    }),
  })
  if (result.kind === 'released') return
  const detail = 'decision' in result ? result.decision : result.message
  throw new Error(
    typeof detail === 'string' ? detail : 'reason' in detail ? detail.reason : detail.kind,
  )
}

export async function reclaimMachineChangeTree(selector: string): Promise<void> {
  const rows = await changeRows({ selector })
  const candidate = requireSingleReclaimRow(rows, selector)
  const machine = machineId()
  const ownerRefusal = reclaimChangeTreeRefusal({ treeMachine: candidate.tree.machine, machine })
  if (ownerRefusal) throw new Error(ownerRefusal)
  const service = lifecycleService(recordApiClient())
  const ownerSession = sessionId()
  if (!ownerSession) throw new Error('change tree reclaim requires an active session identity')
  const lease = await requireRowLease({
    row: candidate,
    service,
    session: ownerSession,
    machine,
    releaseDesired: true,
  })
  try {
    await executeForcedReclaim({ row: lease.row, service, machine, ownerSession })
  } finally {
    await releaseRowLease({ lease, service, session: ownerSession })
  }
}
