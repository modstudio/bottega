// concern: cleanup sweep session context
/** Expires a gone session's temporary context items, and those of closed workflow cursors. */

import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { survivesBulkRemoval } from '../../../shared/context-item-vocabulary.ts'
import { db, writableDb } from '../database/db.ts'
import { contextItemReadSourceFor } from '../doc/context-item-store.ts'
import {
  dropSessionContextItemsForLifecycle,
  removeCursorContextForLifecycle,
  scopeContextHolders,
  sessionContextHolders,
  sessionResumeBriefState,
} from '../doc/context-service.ts'
import { isClosedStageState } from '../record/record-task-flow-contract.ts'
import { taskFlowReadStore } from '../workflow/task-flow-store.ts'
import type { CleanupPresentation } from './cleanup.ts'
import { ownerIsGone, UNJUDGED_OWNER_WINDOW_MS } from './cleanup-sweep-decisions.ts'
import { gatherOwnerActivity } from './owner-activity.ts'

export type SessionContextSweepDecision = 'drop' | 'keep' | 'not-owned-by-this-install'

/** Keeps hosted holders unless local owner-activity facts establish this install's ownership. */
export function decideSessionContextSweep(input: {
  readSource: 'local' | 'hosted'
  localOwnerEvidence: boolean
  ownerGone: boolean
  hasUnconsumedResumeBrief: boolean
}): SessionContextSweepDecision {
  if (input.readSource === 'hosted' && !input.localOwnerEvidence) return 'not-owned-by-this-install'
  if (input.hasUnconsumedResumeBrief || !input.ownerGone) return 'keep'
  return 'drop'
}

export function sessionContextOwnershipLine(count: number): string {
  return `session context: kept ${count} holder${count === 1 ? '' : 's'} not owned by this install`
}

function sessionContextResumeUnreadableLine(count: number): string {
  return `session context: kept ${count} holder${count === 1 ? '' : 's'} because hosted resume briefs could not be read`
}

/** Null when a record space could not be read, which fails the pass instead of reading as empty. */
async function readSessionHolders(database: Database, presentation: CleanupPresentation) {
  try {
    return await sessionContextHolders(database)
  } catch (error) {
    presentation.error(
      `session context unavailable: ${error instanceof Error ? error.message : String(error)}`,
    )
    return null
  }
}

function reportKeptHolders(
  presentation: CleanupPresentation,
  notOwned: number,
  resumeUnreadable: number,
): void {
  if (notOwned) presentation.log(sessionContextOwnershipLine(notOwned))
  if (resumeUnreadable) presentation.log(sessionContextResumeUnreadableLine(resumeUnreadable))
}

export async function sweepSessionContext(input: {
  enabled: boolean
  dryRun: boolean
  database?: Database
  presentation: CleanupPresentation
}): Promise<boolean> {
  if (!input.enabled) return false
  const database = input.database ?? (input.dryRun ? db() : writableDb())
  let failed = false
  let notOwned = 0
  let resumeUnreadable = 0
  const keptRulings: KeptRulings = { count: 0, sessions: [] }
  const readSource = contextItemReadSourceFor(database)
  const holders = await readSessionHolders(database, input.presentation)
  if (!holders) return true
  for (const holder of holders) {
    const activity = gatherOwnerActivity(database, {
      ownerSessionId: holder.session,
      holderActivityAt: holder.updatedAt,
    })
    const gone = ownerIsGone({
      ...activity,
      now: Date.now(),
      windowMs: UNJUDGED_OWNER_WINDOW_MS,
    })
    if (readSource === 'hosted' && !activity.localOwnerEvidence) {
      notOwned++
      continue
    }
    const resumeBrief = await sessionResumeBriefState(readSource, database, holder.session)
    if (resumeBrief === 'unreadable') resumeUnreadable++
    const decision = decideSessionContextSweep({
      readSource,
      localOwnerEvidence: activity.localOwnerEvidence,
      ownerGone: gone,
      hasUnconsumedResumeBrief: resumeBrief !== 'absent',
    })
    if (decision === 'not-owned-by-this-install') continue
    if (decision === 'drop' && (await dropSweptHolder(input, holder, keptRulings))) failed = true
  }
  reportKeptHolders(input.presentation, notOwned, resumeUnreadable)
  reportKeptRulings(input.presentation, keptRulings)
  return failed
}

type KeptRulings = { count: number; sessions: string[] }

function reportKeptRulings(presentation: CleanupPresentation, kept: KeptRulings): void {
  if (!kept.count) return
  presentation.log(
    `session context: kept ${kept.count} ruling${kept.count === 1 ? '' : 's'} on gone sessions; show each with ${PLATFORM_SLUG} agent context show --json --session <id> for ${kept.sessions.join(', ')}`,
  )
}

async function dropSweptHolder(
  input: Parameters<typeof sweepSessionContext>[0],
  holder: Awaited<ReturnType<typeof sessionContextHolders>>[number],
  keptRulings: KeptRulings,
): Promise<boolean> {
  let failed = false
  for (const drop of await dropSessionContextItemsForLifecycle({
    session: holder.session,
    items: holder.items,
    reason: `machine sweep owner gone past ${UNJUDGED_OWNER_WINDOW_MS}ms`,
    dryRun: input.dryRun,
  })) {
    const label = `${holder.holder}/${drop.item.id} (${drop.item.kind})`
    if (drop.outcome === 'kept') {
      keptRulings.count++
      if (!keptRulings.sessions.includes(holder.session)) keptRulings.sessions.push(holder.session)
    } else if (drop.outcome === 'would-drop') input.presentation.log(`would drop context ${label}`)
    else if (drop.outcome === 'dropped') input.presentation.log(`dropped context ${label}`)
    else if (drop.outcome === 'already-absent')
      input.presentation.log(`context already absent ${label}`)
    else if (drop.outcome === 'failed' && drop.error) {
      failed = true
      input.presentation.error(`context drop failed ${label}: ${drop.error}`)
    }
  }
  return failed
}

async function readCursorHolders(database: Database, presentation: CleanupPresentation) {
  try {
    return await scopeContextHolders('cursor', database)
  } catch (error) {
    presentation.error(
      `cursor context unavailable: ${error instanceof Error ? error.message : String(error)}`,
    )
    return null
  }
}

async function sweepClosedCursorHolder(
  input: Parameters<typeof sweepSessionContext>[0],
  database: Database,
  holder: Awaited<ReturnType<typeof scopeContextHolders>>[number],
  notOwned: { count: number },
): Promise<boolean> {
  if (holder.items.every(survivesBulkRemoval)) return false
  try {
    const stage = await taskFlowReadStore(database).stageByRecordId(holder.holderId)
    if (!stage || !isClosedStageState(stage.state)) return false
    if (
      contextItemReadSourceFor(database) === 'hosted' &&
      !ownsCursor(database, stage.session_id, holder.updatedAt)
    ) {
      notOwned.count++
      return false
    }
    const { removed } = await removeCursorContextForLifecycle({
      cursorRecordId: holder.holderId,
      project: stage.project,
      dryRun: input.dryRun,
      database,
    })
    input.presentation.log(
      `${input.dryRun ? 'would drop' : 'dropped'} ${removed} context item${removed === 1 ? '' : 's'} on ${holder.holder}`,
    )
    return false
  } catch (error) {
    input.presentation.error(
      `context drop failed ${holder.holder}: ${error instanceof Error ? error.message : String(error)}`,
    )
    return true
  }
}

/** A hosted space lists other installs' cursors; only a locally known owner is this install's. */
function ownsCursor(database: Database, session: string | null, updatedAt: string): boolean {
  if (!session) return false
  return gatherOwnerActivity(database, { ownerSessionId: session, holderActivityAt: updatedAt })
    .localOwnerEvidence
}

/** Removes the temporary context of cursors already finished, abandoned or expired. */
export async function sweepCursorContext(
  input: Parameters<typeof sweepSessionContext>[0],
): Promise<boolean> {
  if (!input.enabled) return false
  const database = input.database ?? (input.dryRun ? db() : writableDb())
  const holders = await readCursorHolders(database, input.presentation)
  if (!holders) return true
  let failed = false
  const notOwned = { count: 0 }
  for (const holder of holders)
    if (await sweepClosedCursorHolder(input, database, holder, notOwned)) failed = true
  if (notOwned.count)
    input.presentation.log(
      `cursor context: kept ${notOwned.count} holder${notOwned.count === 1 ? '' : 's'} not owned by this install`,
    )
  return failed
}
