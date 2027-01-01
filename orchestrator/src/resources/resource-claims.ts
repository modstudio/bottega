// concern: resource-claims
/**
 * Knows durable resource claims and their lifecycle states.
 * Must not know resource creation, Git operations, close-out policy, or the CLI.
 */

import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { realpathOrSpelled } from '../git/checkout-identity.ts'
import { PORT_BLOCK_SIZE } from '../recipe/recipe-schema.ts'
import { TERMINAL_RUN_STATUS_SQL } from '../run/run-status.ts'
import { SYNTHETIC_LIFECYCLE_JOBS } from '../run/synthetic-lifecycle-job.ts'
import {
  branchClaimKey,
  type ClaimOwner,
  insertClaim,
  RESOURCE_CLAIM_KINDS,
  type ResourceClaimKind,
} from './resource-step-recorder.ts'

export const RESOURCE_CLAIM_MIGRATION = '0020_resource_claim'
export const RECIPE_PORT_BAND: PortBand = { start: 21000, end: 25000 }

export type ResourceClaimState =
  | 'pending'
  | 'claimed'
  | 'released'
  | 'retained'
  | 'forgotten'
  | 'absent'
  | 'stuck'
export type PortBand = { start: number; end: number }
export type PortBlockProbe = (port: number) => boolean
const CLAIM_SETTLEMENT_VERBS = [
  'discard',
  'abandon',
  'cleanup:discardRun',
  'reclaim',
  'create-cleanup',
  'branch-settlement:settleDeletedBranch',
  'tracked-recipe:trackedAllocator',
  'tracked-recipe:createTrackedRecipe',
  'tracked-recipe:teardownTrackedRecipe',
  'ref-guard:removeSharedRefGuard',
  'canon-mirror:runCanonMirror',
  'run-resource-step-recording:recordRunLeaseStep',
  'worktree-remove:removeFor',
  'change-reconcile:teardownChildren',
  'claim-reconciliation:reconcileClaimUnderLock',
  'resource-step-recorder:markResourceStepStuck',
  'resource-step-recorder:completeResourceStep',
  'close-out:terminal',
  'close-out:sweep',
  'close-out:requested',
  'close-out:operator-removal',
  'close-out:landed',
  'close-out:failed-provision',
] as const
export type ClaimSettlementVerb = (typeof CLAIM_SETTLEMENT_VERBS)[number]
export type ClaimSettlementBy = { verb: ClaimSettlementVerb; session: string | null }

export function claimSettlement(detail: string, verb: ClaimSettlementVerb, session: string | null) {
  return { detail, by: { verb, session } }
}
export type CloseOutClaimOutcome = 'released' | 'forgotten' | 'held' | 'live' | 'absent' | 'failed'
export type SandboxDirectoryReleaseInput = {
  terminal: boolean
  liveTurn: boolean
  liveProcess: boolean | null
  landingOrHookHold: string | null
  worktreeState: ResourceClaimState | 'no-tree'
  directoryExists: boolean
}
export type SandboxDirectoryReleaseDecision = 'release' | 'absent' | `keep:${string}`
type CheckoutRemovalAttribution = {
  attribution: 'tree_removal' | 'unattributed'
  removalSession: string | null
  removalRun: string | null
}

export type ClaimedWorktreeOwner = {
  record_id: string
  job: string
  allocation_key: string
}

/** Whether this exact checkout was minted as a commit-keyed shared reader. */
export function isSharedReaderWorktreeClaim(database: Database, path: string): boolean {
  const canonicalPath = realpathOrSpelled(path)
  const claims = database
    .query(`SELECT allocation_key,identity FROM resource_claim WHERE kind='worktree'`)
    .all() as { allocation_key: string; identity: string | null }[]
  return claims.some((claim) => {
    if (realpathOrSpelled(claim.allocation_key) !== canonicalPath || !claim.identity) return false
    try {
      return JSON.parse(claim.identity).sharedReader === true
    } catch {
      return false
    }
  })
}

/** Runs whose live worktree claim resolves to the requested filesystem path. */
export function runsClaimingWorktreePath(
  database: Database,
  path: string,
  excludeRunId?: string,
): ClaimedWorktreeOwner[] {
  const excludedRoot = excludeRunId
    ? ((
        database
          .query(
            'SELECT COALESCE(parent_run_record_id,record_id) root_record_id FROM run WHERE record_id=?',
          )
          .get(excludeRunId) as { root_record_id: string } | null
      )?.root_record_id ?? excludeRunId)
    : null
  const canonicalPath = realpathOrSpelled(path)
  const claimed = database
    .query(
      `SELECT run.record_id,run.job,resource_claim.allocation_key
       FROM resource_claim
       JOIN run ON run.record_id=resource_claim.root_run_record_id
       WHERE resource_claim.kind='worktree' AND resource_claim.state='claimed'
       ORDER BY run.number`,
    )
    .all() as ClaimedWorktreeOwner[]
  return claimed.filter(
    (row) =>
      row.record_id !== excludedRoot && realpathOrSpelled(row.allocation_key) === canonicalPath,
  )
}

/** One refusal for every surface that protects a worktree held by another conversation. */
export function claimedWorktreeRefusal(
  database: Database,
  path: string,
  platformSlug: string,
  actingRunId?: string,
): string | null {
  const claimants = runsClaimingWorktreePath(database, path, actingRunId)
  if (!claimants.length) return null
  const ids = claimants.map((row) => row.record_id)
  const first = ids[0]!
  return (
    `worktree ${path} is in use by run(s) ${ids.join(', ')}; ` +
    `once run ${first} is finished with the tree, close it out with ` +
    `${platformSlug} run close-out ${first}`
  )
}

/** Attribution proved by a worktree claim explicitly released after a run began. */
export function checkoutRemovalAttribution(
  database: Database,
  checkout: string,
  startedAt: string,
): CheckoutRemovalAttribution {
  const removal = database
    .query(
      `SELECT resource_claim.root_run_record_id removal_run, run.session_id removal_session
       FROM resource_claim JOIN run ON run.record_id=resource_claim.root_run_record_id
       WHERE resource_claim.kind='worktree' AND resource_claim.allocation_key=?
         AND resource_claim.state='released'
         AND datetime(resource_claim.settled_at) >= datetime(?)
       ORDER BY resource_claim.settled_at DESC, resource_claim.record_id DESC LIMIT 1`,
    )
    .get(checkout, startedAt) as {
    removal_run: string
    removal_session: string | null
  } | null
  return {
    attribution: removal ? 'tree_removal' : 'unattributed',
    removalSession: removal?.removal_session ?? null,
    removalRun: removal?.removal_run ?? null,
  }
}

export type RecipeDatabaseProvider = 'postgres-template' | 'mysql-dump' | 'compose'

export type ResourceCreation = 'sandbox_directory' | 'trust_heading' | 'serve_port' | 'database'

export function claimKindForCreation(creation: ResourceCreation): ResourceClaimKind {
  switch (creation) {
    case 'sandbox_directory':
      return 'sandbox_dir'
    case 'trust_heading':
      return 'trust_entry'
    case 'serve_port':
      return 'port'
    case 'database':
      return 'database'
  }
}

export function worktreeClaimRow(path: string, head: string, sharedReader: boolean, label: string) {
  return {
    kind: 'worktree' as const,
    allocationKey: path,
    identity: JSON.stringify({ path, head, ...(sharedReader ? { sharedReader: true } : {}) }),
    label,
  }
}

export function sandboxDirectoryClaimRow(path: string, rootRunId: string) {
  return {
    kind: claimKindForCreation('sandbox_directory'),
    allocationKey: path,
    identity: path,
    label: rootRunId,
  }
}

export function trustEntryClaimRow(heading: string, storePath: string, rootRunId: string) {
  return {
    kind: claimKindForCreation('trust_heading'),
    allocationKey: heading,
    identity: storePath,
    label: rootRunId,
  }
}

export function lowestFreePort(band: PortBand, claimedPorts: readonly number[]): number | null {
  const claimed = new Set(claimedPorts)
  for (let port = band.start; port < band.end; port++) {
    if (!claimed.has(port)) return port
  }
  return null
}

export function recipePortAllocation(
  band: PortBand,
  claimedPorts: readonly number[],
  existingClaimedPort: number | null,
): { action: 'reuse' | 'claim'; port: number } | { action: 'full' } {
  if (existingClaimedPort !== null) return { action: 'reuse', port: existingClaimedPort }
  const port = lowestFreePort(band, claimedPorts)
  return port === null ? { action: 'full' } : { action: 'claim', port }
}

function alignedPortBlockStarts(band: PortBand, size = PORT_BLOCK_SIZE): number[] {
  const first = Math.ceil(band.start / size) * size
  const starts: number[] = []
  for (let start = first; start + size <= band.end; start += size) starts.push(start)
  return starts
}

/** Lease one aligned block after proving every port bindable. The UNIQUE index is the race guard. */
export function claimRecipePortBlock(
  database: Database,
  input: ClaimOwner & {
    claimedAt: string
    band: PortBand
    label: string
    probe: PortBlockProbe
    contention?(start: number, reason: 'claimed' | 'bind'): void
  },
): number {
  const existing = database
    .query(
      `SELECT allocation_key FROM resource_claim
       WHERE label=? AND kind='port' AND state='claimed'
         AND allocation_key LIKE 'ports:%'
       ORDER BY claimed_at DESC,record_id DESC LIMIT 1`,
    )
    .get(input.label) as { allocation_key: string } | null
  if (existing) return Number(existing.allocation_key.slice('ports:'.length))

  const liveClaims = database
    .query(
      "SELECT allocation_key FROM resource_claim WHERE kind='port' AND state='claimed' AND (allocation_key LIKE 'ports:%' OR allocation_key LIKE 'port:%')",
    )
    .all() as { allocation_key: string }[]
  const claimedBlocks = new Set(
    liveClaims
      .filter((row) => row.allocation_key.startsWith('ports:'))
      .map((row) => Number(row.allocation_key.slice('ports:'.length))),
  )
  const claimedPorts = new Set(
    liveClaims
      .filter((row) => row.allocation_key.startsWith('port:'))
      .map((row) => Number(row.allocation_key.slice('port:'.length))),
  )
  for (const start of alignedPortBlockStarts(input.band)) {
    if (
      claimedBlocks.has(start) ||
      Array.from({ length: PORT_BLOCK_SIZE }, (_, offset) => start + offset).some((port) =>
        claimedPorts.has(port),
      )
    ) {
      input.contention?.(start, 'claimed')
      continue
    }
    if (
      !Array.from({ length: PORT_BLOCK_SIZE }, (_, offset) => start + offset).every(input.probe)
    ) {
      input.contention?.(start, 'bind')
      continue
    }
    try {
      database
        .query(
          `INSERT INTO resource_claim
           (record_id,root_run_record_id,run_record_id,project_record_id,kind,allocation_key,identity,label,state,claimed_at)
           VALUES (?,?,?,?,'port',?,?,?,'claimed',?)`,
        )
        .run(
          newRecordId(),
          input.rootRunId,
          input.runId,
          input.projectId,
          `ports:${start}`,
          JSON.stringify({ runId: input.runId, projectId: input.projectId, size: PORT_BLOCK_SIZE }),
          input.label,
          input.claimedAt,
        )
      return start
    } catch (error) {
      if (!String((error as Error)?.message ?? error).includes('UNIQUE constraint failed'))
        throw error
      input.contention?.(start, 'claimed')
    }
  }
  throw new Error(
    `recipe port band [${input.band.start}, ${input.band.end}) has no bindable ${PORT_BLOCK_SIZE}-port block; release a ports lease or stop the foreign listener and retry`,
  )
}

export function releaseRecipePortBlocksByLabel(
  database: Database,
  input: { label: string; settledAt: string; detail: string; by: ClaimSettlementBy },
): number {
  return database
    .query(
      `UPDATE resource_claim
       SET state='released',settled_at=?,settled_detail=?,settled_verb=?,settled_session=?
       WHERE kind='port' AND allocation_key LIKE 'ports:%' AND label=? AND state='claimed'`,
    )
    .run(input.settledAt, input.detail, input.by.verb, input.by.session, input.label).changes
}

export function recipePortBlockLeases(
  database: Database,
  limit = 1_000,
): { allocationKey: string; label: string }[] {
  return database
    .query<{ allocationKey: string; label: string }, [number]>(
      `SELECT allocation_key allocationKey,label
       FROM resource_claim
       WHERE kind='port' AND allocation_key LIKE 'ports:%' AND state='claimed'
       ORDER BY allocation_key LIMIT ?`,
    )
    .all(limit)
}

export function indexAllocation(
  claimedIndexes: readonly number[],
  existingClaimedIndex: number | null,
  renderAllocationKeys: (index: number) => readonly string[],
  claimedAllocationKeys: readonly string[],
): { action: 'reuse' | 'claim'; index: number } {
  if (existingClaimedIndex !== null) return { action: 'reuse', index: existingClaimedIndex }
  const claimed = new Set(claimedIndexes)
  const held = new Set(claimedAllocationKeys)
  const renderedKeyCount = renderAllocationKeys(1).length
  const upperBound = claimed.size + held.size * renderedKeyCount + 1
  for (let index = 1; index <= upperBound; index++) {
    if (claimed.has(index)) continue
    if (renderAllocationKeys(index).some((key) => held.has(key))) continue
    return { action: 'claim', index }
  }
  throw new Error(
    `index allocation renderer did not leave a free value within its finite bound; report this allocation defect with ${PLATFORM_SLUG} note new`,
  )
}

export function stringAllocationKey(projectId: string, value: string): string {
  return `string:${projectId}:${value}`
}

export function databaseAllocationKey(engine: string, value: string): string {
  return `${engine}:${value}`
}

export function allocationCollisionMessage(input: {
  kind: 'string' | 'database'
  name: string
  value: string
  holderRootRunId: string
  templateHasIndex: boolean
}): string {
  const held =
    `${input.kind} allocation "${input.name}" value "${input.value}" is held by run ` +
    input.holderRootRunId
  return input.templateHasIndex
    ? `${held} even though its template already contains {index}; report this allocation defect with ${PLATFORM_SLUG} note new`
    : `${held}; include {index} in its template`
}

export function stringClaimDecision(
  existingValue: string | null,
  heldByRootRunId: string | null,
  requestedRootRunId: string,
): 'reuse' | 'claim' | 'collision' {
  if (existingValue !== null) return 'reuse'
  if (heldByRootRunId === null) return 'claim'
  return heldByRootRunId === requestedRootRunId ? 'reuse' : 'collision'
}

export function fillStringAllocationTemplate(
  name: string,
  template: string,
  vars: Record<string, string>,
): string {
  for (const match of template.matchAll(/\{([^{}]+)\}/g)) {
    if (!(match[1]! in vars)) {
      throw new Error(`unavailable placeholder {${match[1]}} in string allocation "${name}"`)
    }
  }
  return template.replace(/\{([^{}]+)\}/g, (_placeholder, key: string) => vars[key]!)
}

export function settledStateForDatabaseTeardown(
  databaseDropped: boolean,
): Extract<ResourceClaimState, 'released' | 'retained'> {
  return databaseDropped ? 'released' : 'retained'
}

export function settledStateForWorktreeResource(
  worktreeState: Exclude<ResourceClaimState, 'claimed'>,
  kind: ResourceClaimKind,
): ResourceClaimState | null {
  if (worktreeState === 'retained') return null
  if (kind === 'port' || kind === 'index' || kind === 'string') return 'released'
  return null
}

export function createdWorktreeClaimKinds(input: {
  owned: boolean
  mintedBranch: string | null
}): ResourceClaimKind[] {
  if (!input.owned) return []
  return input.mintedBranch ? ['worktree', 'branch'] : ['worktree']
}

export function settledStateForCloseOut(
  outcome: CloseOutClaimOutcome,
  kind: ResourceClaimKind,
): ResourceClaimState | null {
  if (kind === 'worktree' && outcome === 'released') return 'released'
  if (kind === 'worktree' && outcome === 'forgotten') return 'forgotten'
  if (kind === 'worktree' && outcome === 'absent') return 'absent'
  if (kind === 'branch' && outcome === 'released') return 'retained'
  return null
}

/** Decide sandbox-home release from conversation liveness and the settled tree outcome. */
export function sandboxDirectoryRelease(
  input: SandboxDirectoryReleaseInput,
): SandboxDirectoryReleaseDecision {
  if (!input.directoryExists) return 'absent'
  if (!input.terminal) return 'keep:conversation is not terminal'
  if (input.liveTurn) return 'keep:conversation has a live turn'
  if (input.liveProcess === null) return 'keep:process liveness could not be established'
  if (input.liveProcess) return 'keep:conversation has a live process'
  if (input.landingOrHookHold !== null) return `keep:${input.landingOrHookHold}`
  if (input.worktreeState === 'claimed' || input.worktreeState === 'retained') {
    return 'keep:worktree is still held'
  }
  return 'release'
}

export function recordSandboxDirectoryClaim(
  database: Database,
  input: ClaimOwner & { path: string; claimedAt: string },
): void {
  insertClaim(database, {
    ...input,
    ...sandboxDirectoryClaimRow(input.path, input.rootRunId),
  })
}

export function recordTrustEntryClaims(
  database: Database,
  input: ClaimOwner & { headings: string[]; storePath: string; claimedAt: string },
): void {
  for (const heading of input.headings) {
    insertClaim(database, {
      ...input,
      ...trustEntryClaimRow(heading, input.storePath, input.rootRunId),
    })
  }
}

export function claimRecipePort(
  database: Database,
  input: ClaimOwner & { claimedAt: string; band: PortBand; name?: string },
): number {
  const nameFilter =
    input.name === undefined
      ? "json_type(identity,'$.name') IS NULL"
      : "json_extract(identity,'$.name')=?"
  const existing = database
    .query(
      `SELECT allocation_key FROM resource_claim
       WHERE root_run_record_id=? AND kind='port' AND state='claimed'
         AND ${nameFilter}
       ORDER BY claimed_at DESC,record_id DESC LIMIT 1`,
    )
    .get(...(input.name === undefined ? [input.rootRunId] : [input.rootRunId, input.name])) as {
    allocation_key: string
  } | null
  const existingPort = existing ? Number(existing.allocation_key.slice('port:'.length)) : null
  const claimedPorts = (
    database
      .query(
        "SELECT allocation_key FROM resource_claim WHERE kind='port' AND state='claimed' AND allocation_key LIKE 'port:%'",
      )
      .all() as { allocation_key: string }[]
  ).map((row) => Number(row.allocation_key.slice('port:'.length)))
  const claimedBlockPorts = (
    database
      .query(
        "SELECT allocation_key FROM resource_claim WHERE kind='port' AND state='claimed' AND allocation_key LIKE 'ports:%'",
      )
      .all() as { allocation_key: string }[]
  ).flatMap((row) => {
    const start = Number(row.allocation_key.slice('ports:'.length))
    return Array.from({ length: PORT_BLOCK_SIZE }, (_, offset) => start + offset)
  })
  const attempted = new Set([...claimedPorts, ...claimedBlockPorts])
  const bandSize = input.band.end - input.band.start

  for (let attempt = 0; attempt < bandSize; attempt++) {
    const decision = recipePortAllocation(input.band, [...attempted], existingPort)
    if (decision.action === 'full') break
    if (decision.action === 'reuse') return decision.port
    try {
      database
        .query(
          `INSERT INTO resource_claim
           (record_id,root_run_record_id,run_record_id,project_record_id,kind,allocation_key,identity,label,state,claimed_at)
           VALUES (?,?,?,?,'port',?,?,?,'claimed',?)`,
        )
        .run(
          newRecordId(),
          input.rootRunId,
          input.runId,
          input.projectId,
          `port:${decision.port}`,
          JSON.stringify({
            runId: input.runId,
            projectId: input.projectId,
            ...(input.name === undefined ? {} : { name: input.name }),
          }),
          String(input.rootRunId),
          input.claimedAt,
        )
      return decision.port
    } catch (error) {
      if (!String((error as Error)?.message ?? error).includes('UNIQUE constraint failed')) {
        throw error
      }
      attempted.add(decision.port)
    }
  }

  const liveClaims = (
    database
      .query(
        `SELECT COUNT(*) count FROM resource_claim
         WHERE kind='port' AND state='claimed'
           AND CAST(SUBSTR(allocation_key, 6) AS INTEGER)>=?
           AND CAST(SUBSTR(allocation_key, 6) AS INTEGER)<?`,
      )
      .get(input.band.start, input.band.end) as { count: number }
  ).count
  throw new Error(
    `recipe port band [${input.band.start}, ${input.band.end}) is full: ${liveClaims} live claims`,
  )
}

export function claimIndex(
  database: Database,
  input: ClaimOwner & {
    projectId: string
    claimedAt: string
    renderAllocationKeys: (index: number) => readonly string[]
  },
): number {
  const existing = database
    .query(
      `SELECT allocation_key FROM resource_claim
       WHERE root_run_record_id=? AND project_record_id=? AND kind='index' AND state='claimed'
       ORDER BY claimed_at DESC,record_id DESC LIMIT 1`,
    )
    .get(input.rootRunId, input.projectId) as { allocation_key: string } | null
  const existingIndex = existing ? Number(existing.allocation_key.split(':').at(-1)) : null
  const claimedIndexes = (
    database
      .query(
        `SELECT allocation_key FROM resource_claim
         WHERE project_record_id=? AND kind='index' AND state='claimed'`,
      )
      .all(input.projectId) as { allocation_key: string }[]
  ).map((row) => Number(row.allocation_key.split(':').at(-1)))
  const claimedAllocationKeys = (
    database
      .query(
        `SELECT allocation_key FROM resource_claim
         WHERE root_run_record_id<>?
           AND ((kind='database' AND state IN ('claimed','retained'))
             OR (kind='string' AND state='claimed' AND project_record_id=?))`,
      )
      .all(input.rootRunId, input.projectId) as { allocation_key: string }[]
  ).map((row) => row.allocation_key)
  const attempted = new Set(claimedIndexes)

  while (true) {
    const decision = indexAllocation(
      [...attempted],
      existingIndex,
      input.renderAllocationKeys,
      claimedAllocationKeys,
    )
    if (decision.action === 'reuse') return decision.index
    try {
      database
        .query(
          `INSERT INTO resource_claim
           (record_id,root_run_record_id,run_record_id,project_record_id,kind,allocation_key,identity,label,state,claimed_at)
           VALUES (?,?,?,?,'index',?,?,?,'claimed',?)`,
        )
        .run(
          newRecordId(),
          input.rootRunId,
          input.runId,
          input.projectId,
          `index:${input.projectId}:${decision.index}`,
          JSON.stringify({ runId: input.runId, projectId: input.projectId }),
          String(input.rootRunId),
          input.claimedAt,
        )
      return decision.index
    } catch (error) {
      if (!String((error as Error)?.message ?? error).includes('UNIQUE constraint failed')) {
        throw error
      }
      attempted.add(decision.index)
    }
  }
}

export function claimString(
  database: Database,
  input: ClaimOwner & {
    projectId: string
    name: string
    value: string
    claimedAt: string
    templateHasIndex: boolean
  },
): string {
  const existing = database
    .query(
      `SELECT allocation_key FROM resource_claim
       WHERE root_run_record_id=? AND project_record_id=? AND kind='string' AND state='claimed'
         AND json_extract(identity,'$.name')=?
       ORDER BY claimed_at DESC,record_id DESC LIMIT 1`,
    )
    .get(input.rootRunId, input.projectId, input.name) as { allocation_key: string } | null
  const existingValue = existing
    ? existing.allocation_key.slice(stringAllocationKey(input.projectId, '').length)
    : null
  const allocationKey = stringAllocationKey(input.projectId, input.value)
  const holder = database
    .query(
      `SELECT root_run_record_id FROM resource_claim
       WHERE kind='string' AND allocation_key=? AND state='claimed'`,
    )
    .get(allocationKey) as { root_run_record_id: string } | null
  const decision = stringClaimDecision(
    existingValue,
    holder?.root_run_record_id ?? null,
    input.rootRunId,
  )
  if (decision === 'reuse') return existingValue ?? input.value
  if (decision === 'collision') {
    throw new Error(
      allocationCollisionMessage({
        kind: 'string',
        name: input.name,
        value: input.value,
        holderRootRunId: holder!.root_run_record_id,
        templateHasIndex: input.templateHasIndex,
      }),
    )
  }
  try {
    database
      .query(
        `INSERT INTO resource_claim
         (record_id,root_run_record_id,run_record_id,project_record_id,kind,allocation_key,identity,label,state,claimed_at)
         VALUES (?,?,?,?,'string',?,?,?,'claimed',?)`,
      )
      .run(
        newRecordId(),
        input.rootRunId,
        input.runId,
        input.projectId,
        allocationKey,
        JSON.stringify({ runId: input.runId, projectId: input.projectId, name: input.name }),
        String(input.rootRunId),
        input.claimedAt,
      )
    return input.value
  } catch (error) {
    if (!String((error as Error)?.message ?? error).includes('UNIQUE constraint failed'))
      throw error
    const collided = database
      .query(
        `SELECT root_run_record_id FROM resource_claim
         WHERE kind='string' AND allocation_key=? AND state='claimed'`,
      )
      .get(allocationKey) as { root_run_record_id: string }
    throw new Error(
      allocationCollisionMessage({
        kind: 'string',
        name: input.name,
        value: input.value,
        holderRootRunId: collided.root_run_record_id,
        templateHasIndex: input.templateHasIndex,
      }),
    )
  }
}

export function claimDatabaseName(
  database: Database,
  input: ClaimOwner & {
    projectId: string
    name: string
    engine: string
    value: string
    claimedAt: string
    templateHasIndex: boolean
  },
): string {
  const existing = database
    .query(
      `SELECT allocation_key FROM resource_claim
       WHERE root_run_record_id=? AND project_record_id=? AND kind='database' AND state='claimed'
         AND json_extract(CASE WHEN json_valid(identity) THEN identity END,'$.name')=?
       ORDER BY claimed_at DESC,record_id DESC LIMIT 1`,
    )
    .get(input.rootRunId, input.projectId, input.name) as { allocation_key: string } | null
  const existingSeparator = existing?.allocation_key.indexOf(':') ?? -1
  const existingValue = existing ? existing.allocation_key.slice(existingSeparator + 1) : null
  const allocationKey = databaseAllocationKey(input.engine, input.value)
  const holder = database
    .query(
      `SELECT root_run_record_id FROM resource_claim
       WHERE kind='database' AND allocation_key=? AND state='claimed'`,
    )
    .get(allocationKey) as { root_run_record_id: string } | null
  const decision = stringClaimDecision(
    existingValue,
    holder?.root_run_record_id ?? null,
    input.rootRunId,
  )
  if (decision === 'reuse') return existingValue ?? input.value
  if (decision === 'collision') {
    throw new Error(
      allocationCollisionMessage({
        kind: 'database',
        name: input.name,
        value: input.value,
        holderRootRunId: holder!.root_run_record_id,
        templateHasIndex: input.templateHasIndex,
      }),
    )
  }
  try {
    database
      .query(
        `INSERT INTO resource_claim
         (record_id,root_run_record_id,run_record_id,project_record_id,kind,allocation_key,identity,label,state,claimed_at)
         VALUES (?,?,?,?,'database',?,?,?,'claimed',?)`,
      )
      .run(
        newRecordId(),
        input.rootRunId,
        input.runId,
        input.projectId,
        allocationKey,
        JSON.stringify({ runId: input.runId, projectId: input.projectId, name: input.name }),
        String(input.rootRunId),
        input.claimedAt,
      )
    return input.value
  } catch (error) {
    if (!String((error as Error)?.message ?? error).includes('UNIQUE constraint failed')) {
      throw error
    }
    const collided = database
      .query(
        `SELECT root_run_record_id FROM resource_claim
         WHERE kind='database' AND allocation_key=? AND state='claimed'`,
      )
      .get(allocationKey) as { root_run_record_id: string }
    throw new Error(
      allocationCollisionMessage({
        kind: 'database',
        name: input.name,
        value: input.value,
        holderRootRunId: collided.root_run_record_id,
        templateHasIndex: input.templateHasIndex,
      }),
    )
  }
}

export function releaseRecipeAllocationClaims(
  database: Database,
  input: {
    claimIds: readonly string[]
    settledAt: string
    reason: string
    by: ClaimSettlementBy
  },
): void {
  const update = database.query(
    `UPDATE resource_claim SET state='released',settled_at=?,settled_detail=?,settled_verb=?,settled_session=?
     WHERE record_id=? AND state='claimed' AND kind IN ('port','index','string','database')`,
  )
  for (const id of input.claimIds) {
    update.run(
      input.settledAt,
      `tracked creation failed: ${input.reason}`,
      input.by.verb,
      input.by.session,
      id,
    )
  }
}

export function recipePortClaimForRun(database: Database, runId: string): number | null {
  const claim = database
    .query(
      `SELECT allocation_key FROM resource_claim
       WHERE root_run_record_id=(SELECT COALESCE(parent_run_record_id,record_id) FROM run WHERE record_id=?)
         AND kind='port'
       ORDER BY claimed_at DESC,record_id DESC LIMIT 1`,
    )
    .get(runId) as { allocation_key: string } | null
  if (!claim) return null
  const port = Number(claim.allocation_key.slice('port:'.length))
  return Number.isInteger(port) ? port : null
}

export function recordDatabaseClaim(
  database: Database,
  input: ClaimOwner & {
    provider: RecipeDatabaseProvider
    name: string
    claimedAt: string
  },
): void {
  insertClaim(database, {
    ...input,
    kind: claimKindForCreation('database'),
    allocationKey: `${input.provider}:${input.name}`,
    identity: input.name,
    label: String(input.rootRunId),
  })
}

export function recordCreatedWorktreeClaims(
  database: Database,
  input: ClaimOwner & {
    owned: boolean
    path: string
    head: string
    sharedReader?: boolean
    mintedBranch: string | null
    label: string
    claimedAt: string
  },
): void {
  for (const kind of createdWorktreeClaimKinds({
    owned: input.owned,
    mintedBranch: input.mintedBranch,
  })) {
    const branch = input.mintedBranch
    insertClaim(
      database,
      kind === 'worktree'
        ? {
            ...input,
            ...worktreeClaimRow(input.path, input.head, input.sharedReader === true, input.label),
            shared: input.sharedReader === true,
          }
        : {
            ...input,
            kind,
            allocationKey: branchClaimKey(branch),
            identity: input.head,
          },
    )
  }
}

export function recordRetainedRefClaim(
  database: Database,
  input: ClaimOwner & {
    ref: string
    tip: string
    claimedAt: string
  },
): void {
  insertClaim(database, {
    ...input,
    kind: 'retained_ref',
    allocationKey: input.ref,
    identity: input.tip,
    label: null,
  })
}

export function settleClaims(
  database: Database,
  input: {
    rootRunId: string
    kind: ResourceClaimKind
    state: Exclude<ResourceClaimState, 'claimed'>
    settledAt: string
    detail: string
    by: ClaimSettlementBy
    allocationKey?: string
  },
): void {
  const settled = database
    .query(
      `UPDATE resource_claim SET state=?, settled_at=?, settled_detail=?, settled_verb=?, settled_session=?
       WHERE root_run_record_id=? AND kind=?
         AND (state='claimed' OR (?='released' AND state='retained'))
         AND (? IS NULL OR allocation_key=?)`,
    )
    .run(
      input.state,
      input.settledAt,
      input.detail,
      input.by.verb,
      input.by.session,
      input.rootRunId,
      input.kind,
      input.state,
      input.allocationKey ?? null,
      input.allocationKey ?? null,
    )
  if (settled.changes && input.kind === 'worktree') {
    const allocationState = settledStateForWorktreeResource(input.state, 'port')
    if (allocationState) {
      database
        .query(
          `UPDATE resource_claim SET state=?, settled_at=?, settled_detail=?, settled_verb=?, settled_session=?
           WHERE root_run_record_id=? AND kind IN ('port','index','string') AND state='claimed'`,
        )
        .run(
          allocationState,
          input.settledAt,
          `worktree claim settled: ${input.detail}`,
          input.by.verb,
          input.by.session,
          input.rootRunId,
        )
    }
  }
}

export function settleDatabaseClaim(
  database: Database,
  input: {
    allocationKey: string
    databaseDropped: boolean
    settledAt: string
    detail: string
    by: ClaimSettlementBy
  },
): void {
  const state = settledStateForDatabaseTeardown(input.databaseDropped)
  database
    .query(
      `UPDATE resource_claim SET state=?, settled_at=?, settled_detail=?, settled_verb=?, settled_session=?
       WHERE kind='database' AND allocation_key=? AND state='claimed'`,
    )
    .run(state, input.settledAt, input.detail, input.by.verb, input.by.session, input.allocationKey)
}

function claimedClaimsOnTerminalConversations(
  database: Database,
): { kind: ResourceClaimKind; count: number }[] {
  return database
    .query(
      `SELECT resource_claim.kind, COUNT(*) count
       FROM resource_claim JOIN run ON run.record_id=resource_claim.root_run_record_id
       WHERE resource_claim.state='claimed' AND run.status IN ${TERMINAL_RUN_STATUS_SQL}
         AND run.job NOT IN (${SYNTHETIC_LIFECYCLE_JOBS.map(() => '?').join(',')})
       GROUP BY resource_claim.kind ORDER BY resource_claim.kind`,
    )
    .all(...SYNTHETIC_LIFECYCLE_JOBS) as {
    kind: ResourceClaimKind
    count: number
  }[]
}

export function claimCounts(database: Database): {
  claimed: number
  terminal: number
  byKind: { kind: ResourceClaimKind; count: number }[]
} {
  const claimed = database
    .query("SELECT COUNT(*) count FROM resource_claim WHERE state='claimed'")
    .get() as { count: number }
  return {
    claimed: claimed.count,
    byKind: RESOURCE_CLAIM_KINDS.map((kind) => ({
      kind,
      count: (
        database
          .query("SELECT COUNT(*) count FROM resource_claim WHERE state='claimed' AND kind=?")
          .get(kind) as { count: number }
      ).count,
    })),
    terminal: claimedClaimsOnTerminalConversations(database).reduce(
      (total, group) => total + group.count,
      0,
    ),
  }
}
