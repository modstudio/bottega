// concern: board-canary-report
/** Gathers the facts for each canary target, classifies them and renders the Canary section of board reach. */

import type { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { readMachineValue } from '../../../shared/machine-config.ts'
import { pidAlive } from '../../../shared/process-identity.ts'
import type { HostedBoardReachReceipt } from '../record/record-board-contract.ts'
import { type HostedCanaryMessage, hostedCanaryMessages } from './board-canary-store.ts'
import {
  livePresenceSessions,
  type PresenceFacts,
  type PresenceSession,
  readRegistry,
} from './board-presence-sync.ts'
import { reachSeconds } from './board-reach-bucket.ts'
import {
  BOARD_CANARY_CAUSES,
  BOARD_CANARY_PASS_SECONDS,
  type BoardCanaryTarget,
  classifyCanaryTarget,
  summarizeCanaryTargets,
} from './board-reach-canary.ts'
import { latestBoardRelayAttemptStatus } from './board-relay-attempt-store.ts'
import {
  claudeSessionsDirectory,
  type RegistryStatus,
  registryEntry,
} from './board-relay-claude-socket.ts'
import { readBoardWatchRecord } from './board-watch-record.ts'

/** The report lists this many of the newest canaries; older ones stay in the cache until they expire. */
const BOARD_CANARY_REPORT_LIMIT = 10

type BoardCanaryEntry = {
  messageId: string
  postedAt: string
  targets: BoardCanaryTarget[]
  summary: ReturnType<typeof summarizeCanaryTargets>
}

export type BoardCanaryReport = { canaries: BoardCanaryEntry[] }

type CanaryInput = {
  database: Database
  clock: number
  env: Record<string, string | undefined>
  receipts: HostedBoardReachReceipt[]
  windowStart: string
  registry?: unknown[]
  facts?: PresenceFacts
}

type LocalSession = PresenceSession & { state: RegistryStatus | null }

function localSessions(input: CanaryInput): LocalSession[] {
  const registry = input.registry ?? readRegistry(claudeSessionsDirectory(input.env))
  const facts = input.facts ?? { pidAlive, socketExists: existsSync }
  const states = new Map(
    registry.flatMap((value) => {
      const entry = registryEntry(value)
      return entry ? [[entry.sessionId, entry.status] as const] : []
    }),
  )
  return livePresenceSessions(registry, facts).map((session) => ({
    ...session,
    state: states.get(session.sessionId) ?? null,
  }))
}

type CachedReceiptTimes = { acknowledged_at: string | null; delivered_at: string | null }

/** Both receipt times the local cache holds, including a relay stamp or acknowledgement not yet synced. */
function cachedReceiptTimes(database: Database, messageId: string, session: string) {
  return database
    .query<CachedReceiptTimes, [string, string]>(
      'SELECT acknowledged_at,delivered_at FROM hosted_board_receipt_cache WHERE message_id=? AND reader_session=?',
    )
    .get(messageId, session)
}

/** Seconds from an ISO time to the clock, never negative. */
function secondsSince(iso: string, clock: number): number {
  return Math.max(0, clock - Date.parse(iso)) / 1_000
}

/** Seconds since the receipt was stamped delivered; null when it was not. */
function deliveredAge(deliveredAt: string | null | undefined, clock: number): number | null {
  return deliveredAt ? secondsSince(deliveredAt, clock) : null
}

function localTarget(
  input: CanaryInput,
  message: HostedCanaryMessage,
  session: LocalSession,
  receipt: HostedBoardReachReceipt | undefined,
): BoardCanaryTarget {
  const cached = cachedReceiptTimes(input.database, message.id, session.sessionId)
  const acknowledgedAt = receipt?.acknowledgedAt ?? cached?.acknowledged_at ?? null
  const watch = readBoardWatchRecord(input.database)
  const pull = watch.record
  return {
    session: session.sessionId,
    machine: receipt?.readerMachine ?? null,
    outcome: classifyCanaryTarget({
      deliveredAgeSeconds: deliveredAge(receipt?.deliveredAt ?? cached?.delivered_at, input.clock),
      acknowledgedAfterSeconds: acknowledgedAt
        ? reachSeconds(
            {
              postedAt: message.postedAt,
              sessionStartedAt: new Date(session.startedAt).toISOString(),
            },
            acknowledgedAt,
          )
        : null,
      presenceRow:
        input.database.query('SELECT 1 FROM presence WHERE session_id=?').get(session.sessionId) !==
        null,
      local: true,
      registryState: session.state,
      relayEnabled: readMachineValue('board.relay', input.env) === 'on',
      relayStatus: latestBoardRelayAttemptStatus(session.sessionId, message.id, input.database),
      watcherReadable: watch.error === null,
      lastPullAgeSeconds: pull ? secondsSince(pull.pullAt, input.clock) : null,
    }),
  }
}

function remoteTarget(receipt: HostedBoardReachReceipt, clock: number): BoardCanaryTarget {
  return {
    session: receipt.readerSession,
    machine: receipt.readerMachine,
    outcome: classifyCanaryTarget({
      deliveredAgeSeconds: deliveredAge(receipt.deliveredAt, clock),
      acknowledgedAfterSeconds: receipt.acknowledgedAt
        ? reachSeconds(receipt, receipt.acknowledgedAt)
        : null,
      presenceRow: true,
      local: false,
      registryState: null,
      relayEnabled: false,
      relayStatus: null,
      lastPullAgeSeconds: null,
      watcherReadable: true,
    }),
  }
}

/** One entry per recent canary: every local live session and every remote receipt, reached or with one cause. */
export function boardCanaryReport(input: CanaryInput): BoardCanaryReport {
  const sessions = localSessions(input)
  const localIds = new Set(sessions.map((session) => session.sessionId))
  const messages = hostedCanaryMessages(input.database)
    .filter((message) => message.postedAt >= input.windowStart)
    .slice(-BOARD_CANARY_REPORT_LIMIT)
  return {
    canaries: messages.map((message) => {
      const receipts = input.receipts.filter(
        (row) => row.messageId === message.id && row.readerSession !== message.authorSession,
      )
      const local = sessions
        .filter(
          (session) =>
            session.sessionId !== message.authorSession &&
            session.startedAt <= Date.parse(message.postedAt),
        )
        .map((session) =>
          localTarget(
            input,
            message,
            session,
            receipts.find((row) => row.readerSession === session.sessionId),
          ),
        )
      const remote = receipts
        .filter((row) => !localIds.has(row.readerSession))
        .map((row) => remoteTarget(row, input.clock))
      const targets = [...local, ...remote].sort((left, right) =>
        left.session.localeCompare(right.session),
      )
      return {
        messageId: message.id,
        postedAt: message.postedAt,
        targets,
        summary: summarizeCanaryTargets(targets),
      }
    }),
  }
}

function renderTarget(target: BoardCanaryTarget): string {
  const where = target.machine ? ` (${target.machine})` : ''
  return target.outcome.reached
    ? `  ${target.session}${where}: reached in ${Math.round(target.outcome.seconds)} s`
    : `  ${target.session}${where}: not reached, ${target.outcome.cause}${target.outcome.ageSeconds === undefined ? '' : ` (delivered ${Math.round(target.outcome.ageSeconds)} s ago, no acknowledgement yet)`}`
}

export function renderBoardCanary(report: BoardCanaryReport | null): string[] {
  if (report === null)
    return ['Canary:', 'Canary results come from the hosted board; this board is local.']
  const lines = [`Canary (reached means acknowledged within ${BOARD_CANARY_PASS_SECONDS} s):`]
  if (!report.canaries.length)
    lines.push(
      `No canary was posted in this window; run \`${PLATFORM_SLUG} board canary\` to post one.`,
    )
  for (const canary of report.canaries) {
    const { summary } = canary
    const causes = BOARD_CANARY_CAUSES.filter((cause) => summary.byCause[cause] > 0).map(
      (cause) => `${cause} ${summary.byCause[cause]}`,
    )
    lines.push(
      `${canary.messageId} posted ${canary.postedAt}: targets ${summary.targets}, reached ${summary.reached} (${summary.reachedWithinPass} within ${BOARD_CANARY_PASS_SECONDS} s)${causes.length ? `; not reached: ${causes.join(', ')}` : ''}`,
      ...canary.targets.map(renderTarget),
    )
  }
  return lines
}
