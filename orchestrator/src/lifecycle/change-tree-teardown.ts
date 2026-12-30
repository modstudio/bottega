// concern: lifecycle change tree teardown
/** Applies an allowed change-tree release in the one fixed teardown order. */

import { startBoundedSync } from '../../../shared/bounded-process.ts'
import type { LifecycleResourceRecord } from '../../../shared/lifecycle-contract.ts'
import { db, nowIso, sessionId, writeTransaction } from '../database/db.ts'
import { type ImageCommand, removeOwnedImages } from '../recipe/compose-owned-images.ts'
import { composeCommandPlan } from '../recipe/compose-provision-plan.ts'
import { readConnectionValue } from '../recipe/database-connection.ts'
import { runDatabaseClient } from '../recipe/database-provision.ts'
import { databaseCommandPlan } from '../recipe/database-provision-plan.ts'
import { DOCKER_BUDGET } from '../resources/docker-executable.ts'
import {
  type ClaimSettlementVerb,
  releaseRecipePortBlocksByLabel,
} from '../resources/resource-claims.ts'
import { removeWorktreeDirectory } from '../worktree/worktree-directory-removal.ts'
import { changeTreeToken } from './change-tree-child-name.ts'
import type { MayReleaseDecision, ReleaseObservation } from './may-release.ts'
import { stopRecordedTreeService } from './tree-services.ts'

/** Release the local port-block lease owned by one hosted change tree. */
export function releaseChangeTreePortBlock(treeId: string, verb: ClaimSettlementVerb): void {
  writeTransaction(() => {
    releaseRecipePortBlocksByLabel(db(), {
      label: changeTreeToken(treeId),
      settledAt: nowIso(),
      detail: 'change tree port block released',
      by: { verb, session: sessionId() },
    })
  })
}

export type HostedChild = Pick<
  LifecycleResourceRecord,
  'id' | 'kind' | 'name' | 'observed' | 'undo'
>

export type ChildUndoResult = { ok: true } | { ok: false; detail: string }
type HostedDatabaseUndo = {
  engine: 'postgres' | 'mysql' | 'mariadb' | 'sqlite'
  name: string
  connection?: { key?: unknown; file?: unknown } | null
}

function hostedDatabaseUndoFacts(child: HostedChild): HostedDatabaseUndo | null {
  const undo = child.undo as {
    engine?: unknown
    name?: unknown
    connection?: { key?: unknown; file?: unknown } | null
  } | null
  if (!undo || typeof undo.name !== 'string') return null
  if (!['postgres', 'mysql', 'mariadb', 'sqlite'].includes(String(undo.engine))) return null
  return undo as HostedDatabaseUndo
}

function runHostedSqliteUndo(argv: string[], projectRoot: string): ChildUndoResult {
  try {
    const result = startBoundedSync(argv, { budget: 'process-table', cwd: projectRoot })
    return result.exitCode === 0
      ? { ok: true }
      : { ok: false, detail: `${argv.join(' ')} failed: ${result.stderr.trim()}` }
  } catch (cause) {
    return { ok: false, detail: cause instanceof Error ? cause.message : String(cause) }
  }
}

function runDocker(argv: string[]): ReturnType<ImageCommand> {
  try {
    const result = startBoundedSync(argv, { budget: DOCKER_BUDGET })
    return { ok: result.exitCode === 0, stdout: result.stdout, stderr: result.stderr.trim() }
  } catch (cause) {
    return { ok: false, stdout: '', stderr: cause instanceof Error ? cause.message : String(cause) }
  }
}

export function runHostedComposeUndo(
  child: HostedChild,
  execute: ImageCommand = runDocker,
): ChildUndoResult {
  const undo = child.undo as { project?: unknown; files?: unknown } | null
  if (typeof undo?.project !== 'string' || !Array.isArray(undo.files))
    return { ok: false, detail: 'recorded Compose undo facts are incomplete' }
  const plan = composeCommandPlan({
    recipe: { compose: { files: undo.files as string[] }, create: [] },
    projectName: '',
    rootRunId: '',
    explicitProjectName: undo.project,
    mainComposeProjects: [],
  })
  if (!plan) return { ok: false, detail: 'recorded Compose undo facts produced no plan' }
  const down = execute(plan.down)
  if (!down.ok) return { ok: false, detail: `${plan.down.join(' ')} failed: ${down.stderr}` }
  for (const failure of removeOwnedImages(plan.projectName, execute)) console.error(failure)
  return { ok: true }
}

function runHostedDatabaseUndo(child: HostedChild, projectRoot: string): ChildUndoResult {
  const undo = hostedDatabaseUndoFacts(child)
  if (!undo) return { ok: false, detail: 'recorded database undo facts are incomplete' }
  let plan: ReturnType<typeof databaseCommandPlan>
  try {
    plan = databaseCommandPlan({
      engine: undo.engine,
      name: undo.name,
      from: undo.name,
      reuse: true,
      projectRoot,
      treeRoot: projectRoot,
    })
  } catch (cause) {
    return { ok: false, detail: cause instanceof Error ? cause.message : String(cause) }
  }
  if (undo.engine === 'sqlite') return runHostedSqliteUndo(plan.drop.argv, projectRoot)
  if (typeof undo.connection?.key !== 'string')
    return { ok: false, detail: 'recorded database connection is incomplete' }
  const connection = readConnectionValue(projectRoot, {
    key: undo.connection.key,
    file: typeof undo.connection.file === 'string' ? undo.connection.file : '.env',
  })
  if (!connection.ok) return { ok: false, detail: connection.detail }
  const result = runDatabaseClient({
    command: plan.drop,
    engine: undo.engine,
    connectionValue: connection.value,
    exec: undefined,
    cwd: projectRoot,
    timeoutMs: 120_000,
  })
  return result.exitCode === 0
    ? { ok: true }
    : { ok: false, detail: `database drop failed: ${result.stderr.trim()}` }
}

/** Release hosted children in canonical order, observing each only after its undo succeeds. */
export async function teardownHostedChangeTreeChildren(input: {
  children: readonly HostedChild[]
  projectRoot: string
  treeId: string
  observe(child: HostedChild): Promise<void>
  composeUndo?: (child: HostedChild) => ChildUndoResult
  databaseUndo?: (child: HostedChild) => ChildUndoResult
  serviceUndo?: (child: HostedChild) => ChildUndoResult | Promise<ChildUndoResult>
}): Promise<{ ok: true } | { ok: false; child: HostedChild; step: string; detail: string }> {
  const order = { service: 0, compose: 1, database: 2, ports: 3, tree: 4 }
  for (const child of [...input.children].sort((a, b) => order[a.kind] - order[b.kind])) {
    if (child.observed === 'absent') continue
    let result: ChildUndoResult
    if (child.kind === 'compose')
      result = (input.composeUndo ?? ((row) => runHostedComposeUndo(row)))(child)
    else if (child.kind === 'database')
      result = (input.databaseUndo ?? ((row) => runHostedDatabaseUndo(row, input.projectRoot)))(
        child,
      )
    else if (child.kind === 'ports') {
      releaseChangeTreePortBlock(input.treeId, 'change-reconcile:teardownChildren')
      result = { ok: true }
    } else if (child.kind === 'service')
      result = await (input.serviceUndo ?? stopRecordedTreeService)(child)
    else result = { ok: false, detail: `unsupported child kind ${child.kind}` }
    if (!result.ok) return { ...result, child, step: `${child.kind} undo` }
    await input.observe(child)
  }
  return { ok: true }
}

export function removeChangeTreeDirectory(
  repoRoot: string,
  path: string,
  locked: 'refuse' | 'override',
  requireClean: boolean,
) {
  const result = removeWorktreeDirectory({ repoRoot, path, locked, requireClean })
  if (!result.ok || !result.pending) return result
  return { ok: true as const, message: `pending deletion of ${result.pending}: ${result.reason}` }
}

export type ChangeTreeTeardownPorts = {
  teardownChildren(): Promise<void>
  archiveBranch(): Promise<{ branch: string; archiveRef: string }>
  refreshDecision(): Promise<{ decision: MayReleaseDecision; observation: ReleaseObservation }>
  unlock(): Promise<void>
  relock(): Promise<void>
  removePlain(): Promise<{ ok: true; message?: string } | { ok: false; message: string }>
  recordKeep(message: string): Promise<void>
  deleteBranch(): Promise<void>
  observeAbsent(): Promise<void>
}

export type ChangeTreeTeardownResult =
  | { kind: 'released'; message?: string }
  | { kind: 'kept'; decision: MayReleaseDecision }
  | { kind: 'kept'; message: string }

export class LiveClaimRemovalError extends Error {
  readonly code = 'lifecycle_remove_live_claim'
}

function retainedBranch(
  archive: Awaited<ReturnType<ChangeTreeTeardownPorts['archiveBranch']>> | null,
  observation: ReleaseObservation,
): { retained: boolean; message: string | null } {
  const retained = !observation.landed && observation.unpushed > 0
  return {
    retained,
    message:
      retained && archive
        ? `kept branch ${archive.branch} with ${observation.unpushed} unlanded commits; archived at ${archive.archiveRef}`
        : null,
  }
}

function releasesTree(
  decision: MayReleaseDecision,
): decision is Extract<MayReleaseDecision, { kind: 'release' | 'archive-then-release' }> {
  return decision.kind === 'release' || decision.kind === 'archive-then-release'
}

export async function teardownChangeTree(input: {
  decision: Extract<MayReleaseDecision, { kind: 'release' | 'archive-then-release' }>
  treeObserved: 'unknown' | 'present' | 'absent'
  ports: ChangeTreeTeardownPorts
}): Promise<ChangeTreeTeardownResult> {
  const beforeChildren = await input.ports.refreshDecision()
  if (!releasesTree(beforeChildren.decision))
    return { kind: 'kept', decision: beforeChildren.decision }
  if (!beforeChildren.observation.present && input.treeObserved === 'absent')
    return { kind: 'released' }

  await input.ports.teardownChildren()
  let archive =
    beforeChildren.decision.kind === 'archive-then-release'
      ? await input.ports.archiveBranch()
      : null

  const beforeUnlock = await input.ports.refreshDecision()
  if (!releasesTree(beforeUnlock.decision)) return { kind: 'kept', decision: beforeUnlock.decision }

  if (beforeUnlock.decision.kind === 'archive-then-release' && !archive) {
    archive = await input.ports.archiveBranch()
  }

  const branch = retainedBranch(archive, beforeUnlock.observation)

  let pending: string | undefined
  if (beforeUnlock.observation.present) {
    await input.ports.unlock()
    let removed: Awaited<ReturnType<ChangeTreeTeardownPorts['removePlain']>>
    try {
      removed = await input.ports.removePlain()
    } catch (cause) {
      await input.ports.relock()
      throw cause
    }
    if (!removed.ok) {
      await input.ports.relock()
      await input.ports.recordKeep(removed.message)
      return { kind: 'kept', message: removed.message }
    }
    pending = removed.message
  }
  if (!branch.retained) await input.ports.deleteBranch()
  await input.ports.observeAbsent()
  if (branch.message) await input.ports.recordKeep(branch.message)
  const message = [branch.message, pending].filter(Boolean).join('; ')
  return message ? { kind: 'released', message } : { kind: 'released' }
}
