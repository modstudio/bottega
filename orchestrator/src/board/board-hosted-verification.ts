// concern: hosted-board-verification-state
/** Records and renders the local verification state of the hosted board cache. */

import type { Database } from 'bun:sqlite'
import { db, writableDb, writeTransaction } from '../database/db.ts'
import { hostedBoardVerificationNoticeDecision } from './board-hosted-verification-policy.ts'
import { boardHeaderValue } from './board-policy.ts'

export const BOARD_REFRESH_AT_KEY = 'board_hosted_refresh_at'
export const BOARD_REFRESH_OUTCOME_KEY = 'board_hosted_refresh_outcome'
export const BOARD_VERIFIED_AT_KEY = 'board_hosted_verified_at'
export const BOARD_MONITOR_UNVERIFIED_ANNOUNCED_KEY = 'board_hosted_monitor_unverified_announced'
export const BOARD_VERIFICATION_WARNING_MAX_CHARS = 500

const meta = (database: Database, key: string) =>
  (database.query('SELECT value FROM schema_meta WHERE key=?').get(key) as { value: string } | null)
    ?.value ?? null

function setMeta(database: Database, key: string, value: string): void {
  database
    .query(
      'INSERT INTO schema_meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    )
    .run(key, value)
}

export function recordHostedBoardRefresh(database: Database, at: number, outcome: string): void {
  writeTransaction(() => {
    setMeta(database, BOARD_REFRESH_AT_KEY, new Date(at).toISOString())
    setMeta(database, BOARD_REFRESH_OUTCOME_KEY, outcome)
    if (outcome === 'success') setMeta(database, BOARD_VERIFIED_AT_KEY, new Date(at).toISOString())
  }, database)
}

export function hostedBoardVerificationWarning(database: Database = db()): string | null {
  const outcome = meta(database, BOARD_REFRESH_OUTCOME_KEY)
  if (!outcome?.startsWith('failed:')) return null
  const failedAt = boardHeaderValue(meta(database, BOARD_REFRESH_AT_KEY) ?? 'an unknown time')
  const verifiedAt = boardHeaderValue(meta(database, BOARD_VERIFIED_AT_KEY) ?? 'never')
  const reason = boardHeaderValue(outcome.slice('failed:'.length).trim() || 'unknown failure')
  const identity = meta(database, 'board_hosted_signed_in_user') ? '' : '; identity is unverified'
  return boardHeaderValue(
    `Hosted board cache is unverified; last verified ${verifiedAt}; refresh failed at ${failedAt}: ${reason}${identity}.`,
  ).slice(0, BOARD_VERIFICATION_WARNING_MAX_CHARS)
}

export function takeHostedBoardVerificationTransition(
  database: Database = writableDb(),
  now = Date.now(),
): string | null {
  const warning = hostedBoardVerificationWarning(database)
  const currentlyUnverified = warning !== null
  const announced = meta(database, BOARD_MONITOR_UNVERIFIED_ANNOUNCED_KEY) === 'announced'
  const decision = hostedBoardVerificationNoticeDecision({
    currentlyUnverified,
    lastVerifiedAt: meta(database, BOARD_VERIFIED_AT_KEY),
    now,
    unverifiedNoticeAnnounced: announced,
  })
  writeTransaction(() => {
    setMeta(
      database,
      BOARD_MONITOR_UNVERIFIED_ANNOUNCED_KEY,
      currentlyUnverified && (announced || decision === 'announce-unverified')
        ? 'announced'
        : 'unannounced',
    )
  }, database)
  if (decision === 'announce-unverified') return warning
  if (decision === 'announce-recovered')
    return `Hosted board cache is verified again at ${meta(database, BOARD_VERIFIED_AT_KEY) ?? 'an unknown time'}.`
  return null
}
