// concern: board-identity
/** Resolves a human-facing board-message number or UUID once, at the edge. */

import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { hasRecordIdShape } from '../../../shared/record-id.ts'
import {
  type BoardMessageIdentity,
  boardMessageIdentity,
} from '../identity/board-message-identity.ts'
import { BOARD_READ_REFRESH_BUDGET_MS, refreshHostedBoard } from './board-hosted-cache.ts'
import { cachedHostedBoardMessageKind } from './board-hosted-cache-readers.ts'
import {
  HOSTED_BOARD_PRODUCT_STOPPED_REMEDY,
  hostedBoardStoppedMessage,
} from './board-hosted-refresh-message.ts'
import { requireLocalBoardRead } from './board-local-read-guard.ts'
import { boardHasAdoptedHosted, boardMode, boardModeForId } from './board-mode.ts'
import { parseAudience } from './board-policy.ts'

const ACCEPTED = 'a positive decimal board-message number or a full board-message UUID'
const HOSTED_MESSAGE_ID_REMEDY = `pass the board-message record id (UUID); use ${PLATFORM_SLUG} board thread or a board read verb to find it`

export const hostedBoardMessageNotFoundMessage = (recordId: string): string =>
  `board message ${recordId} is not on the hosted board; find the hosted message id with ${PLATFORM_SLUG} board thread or a board read verb`

export type BoardIdentifierResolution = {
  source: 'local' | 'hosted'
  recordId: string
}

type Environment = Record<string, string | undefined>
export type BoardIdentifierRefresh = typeof refreshHostedBoard

export async function refreshHostedBoardIdentifier(
  database: Database,
  environment: Environment,
  refresh: BoardIdentifierRefresh = refreshHostedBoard,
): Promise<void> {
  const refreshed = await refresh({
    budgetMs: BOARD_READ_REFRESH_BUDGET_MS,
    env: environment,
    database,
  })
  if (refreshed.status !== 'success')
    throw new Error(
      hostedBoardStoppedMessage('message read', refreshed, HOSTED_BOARD_PRODUCT_STOPPED_REMEDY),
    )
}

export function boardMessageKind(
  database: Database,
  recordId: string,
  source: 'local' | 'hosted',
): 'root' | 'reply' | 'missing' {
  if (source === 'hosted') return cachedHostedBoardMessageKind(recordId, database)
  const locality = localMessageIsMachineScoped(database, recordId) ? 'machine-audience' : 'shared'
  requireLocalBoardRead(process.env, database, locality)
  const row = database
    .query<{ thread_root_record_id: string | null }, [string]>(
      `SELECT thread_root_record_id FROM board_message WHERE record_id=? LIMIT 1`,
    )
    .get(recordId)
  if (!row) return 'missing'
  return row.thread_root_record_id === null ? 'root' : 'reply'
}

export function localBoardMessageRootProject(database: Database, recordId: string) {
  const locality = localMessageIsMachineScoped(database, recordId) ? 'machine-audience' : 'shared'
  requireLocalBoardRead(process.env, database, locality)
  return database
    .query<{ author_project: string | null }, [string]>(
      `SELECT root.author_project FROM board_message message JOIN board_message root
       ON root.record_id=COALESCE(message.thread_root_record_id,message.record_id)
       WHERE message.record_id=?`,
    )
    .get(recordId)?.author_project
}

function uploadedShadow(database: Database, recordId: string, kind: 'message' | 'claim'): boolean {
  const row = database
    .query<{ state: 'pending' | 'uploaded' | 'refused' }, [string, string]>(
      `SELECT state FROM board_hosted_adoption_ledger
       WHERE source_record_id=? AND local_kind ${kind === 'claim' ? '=' : '<>'} ?`,
    )
    .get(recordId, 'claim')
  return row?.state === 'uploaded'
}

function hosted(
  database: Database,
  recordId: string,
  noun: string,
  environment: Environment,
  validateHosted: boolean,
): BoardIdentifierResolution {
  if (validateHosted) boardModeForId(recordId, noun, environment, database)
  return { source: 'hosted', recordId }
}

function hostedMessageResolution(
  given: string,
  identity: BoardMessageIdentity,
): BoardIdentifierResolution {
  if (identity.kind === 'number')
    throw new Error(`board message number ${given} is local-only; ${HOSTED_MESSAGE_ID_REMEDY}`)
  if (identity.kind === 'invalid')
    throw new Error(
      `invalid board-message identifier ${JSON.stringify(given)}: expected ${ACCEPTED}`,
    )
  return { source: 'hosted', recordId: identity.recordId }
}

function boardIdentifierMode(
  database: Database,
  environment: Environment,
  validateHosted: boolean,
): 'local' | 'hosted' {
  return validateHosted
    ? boardMode('shared', environment, database)
    : boardHasAdoptedHosted(database)
      ? 'hosted'
      : 'local'
}

function localMessageIsMachineScoped(database: Database, recordId: string): boolean {
  const row = database
    .query<{ audience: string | null }, [string]>(
      `SELECT COALESCE(root.audience,message.audience) AS audience
       FROM board_message AS message
       LEFT JOIN board_message AS root ON root.record_id=message.thread_root_record_id
       WHERE message.record_id=?`,
    )
    .get(recordId)
  if (row?.audience == null) return false
  try {
    return parseAudience(row.audience).kind === 'machine'
  } catch {
    return false
  }
}

export function resolveBoardMessageIdentifier(
  database: Database,
  input: string | number,
  environment: Environment = process.env,
  validateHosted = true,
): BoardIdentifierResolution {
  const given = String(input)
  const mode = boardIdentifierMode(database, environment, validateHosted)
  const identity = boardMessageIdentity(database, given, true)
  if (mode === 'hosted') {
    if (identity.row && localMessageIsMachineScoped(database, identity.row.record_id))
      return { source: 'local', recordId: identity.row.record_id }
    return hostedMessageResolution(given, identity)
  }
  if (identity.kind === 'number') {
    if (!identity.valid)
      throw new Error(
        `invalid board-message identifier ${JSON.stringify(given)}: expected ${ACCEPTED}`,
      )
    if (identity.row) return { source: 'local', recordId: identity.row.record_id }
    throw new Error(`no board message has number ${identity.number}; pass ${ACCEPTED}`)
  }
  if (identity.kind === 'invalid')
    throw new Error(
      `invalid board-message identifier ${JSON.stringify(given)}: expected ${ACCEPTED}`,
    )
  const recordId = identity.recordId
  if (uploadedShadow(database, recordId, 'message'))
    return hosted(database, recordId, 'board message identifier', environment, validateHosted)
  if (identity.row) return { source: 'local', recordId: identity.row.record_id }
  return hosted(database, recordId, 'board message identifier', environment, validateHosted)
}

export function resolveBoardClaimIdentifier(
  database: Database,
  input: string,
  environment: Environment = process.env,
  validateHosted = true,
): BoardIdentifierResolution {
  if (!hasRecordIdShape(input))
    throw new Error(
      `invalid board claim identifier ${JSON.stringify(input)}: expected a full board claim UUID`,
    )
  const recordId = input.toLowerCase()
  const mode = boardIdentifierMode(database, environment, validateHosted)
  if (mode === 'hosted') return { source: 'hosted', recordId }
  const row = database
    .query<{ record_id: string }, [string]>('SELECT record_id FROM board_claim WHERE record_id=?')
    .get(recordId)
  if (uploadedShadow(database, recordId, 'claim'))
    return hosted(database, recordId, 'board claim UUID', environment, validateHosted)
  if (row) return { source: 'local', recordId: row.record_id }
  return hosted(database, recordId, 'board claim UUID', environment, validateHosted)
}

export function resolveLocalBoardMessageIdentifier(
  database: Database,
  input: string | number,
  environment: Environment = process.env,
): string {
  const resolved = resolveBoardMessageIdentifier(database, input, environment)
  if (resolved.source === 'hosted')
    throw new Error(`board message ${JSON.stringify(String(input))} is hosted, not a local row`)
  return resolved.recordId
}

export function resolveBoardDeliveryIdentifier(
  database: Database,
  input: string | number,
  environment: Environment = process.env,
): BoardIdentifierResolution | null {
  try {
    return resolveBoardMessageIdentifier(database, input, environment, false)
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('invalid board-message identifier '))
      return null
    throw error
  }
}
