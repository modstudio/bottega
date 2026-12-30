// concern: brief-injection
/** Records one SessionStart context delivery and its open-cursor facts. */

import type { Database } from 'bun:sqlite'
import { SESSION_START_SOURCES } from '../../../shared/record/schema-session.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { db, nowIso, writeTransaction } from '../database/db.ts'
import { buildBriefInjectionPayload } from '../record/brief-injection-outbox.ts'
import { machineId } from '../record/machine-identity.ts'
import { insertOutboxRow } from '../record/outbox-enqueue.ts'
import { stringifyOutboxPayload } from '../record/outbox-sanitize.ts'
import { openSessionFlowsInMemberSpaces } from '../workflow/current-flow.ts'
import type { TaskFlowOpenSessionStageRow } from '../workflow/task-flow-store.ts'
import { keylessCursorIdle } from './keyless-cursor-idle.ts'
import { SESSION_START_CONTEXT_MAX_CHARS } from './session-start-context-limit.ts'

export { SESSION_START_SOURCES }

type SessionStartSource = (typeof SESSION_START_SOURCES)[number]

export type BriefInjectionInput = {
  sessionId: string
  source: SessionStartSource
  bytes: number
  lines: number
  chars: number
}

export type BriefInjection = BriefInjectionInput & {
  id: string
  at: string
  cursors: number
  keylessCursors: number
  keylessIdleMaxMs: number | null
  overCap: boolean
}

/** Reads the recorded brief measurements in one report window. */
export function briefInjectionWindow(since: string, database: Database = db()) {
  return database
    .query<
      { session_id: string; at: string; source: string; cursors: number; over_cap: number },
      [string]
    >(
      'SELECT session_id,at,source,cursors,over_cap FROM brief_injection WHERE at>=? ORDER BY session_id,at',
    )
    .all(since)
    .map((row) => ({
      sessionId: row.session_id,
      at: row.at,
      source: row.source,
      cursors: row.cursors,
      overCap: Boolean(row.over_cap),
    }))
}

function wholeNonnegative(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new Error(`${name} must be a nonnegative integer`)
}

export function briefInjectionCursorFacts(
  rows: readonly Pick<TaskFlowOpenSessionStageRow, 'workflow_key' | 'updated_at'>[],
  atMs: number,
): Pick<BriefInjection, 'cursors' | 'keylessCursors' | 'keylessIdleMaxMs'> {
  const keyless = rows.filter((row) => row.workflow_key === '')
  const idle = keyless
    .map((row) => keylessCursorIdle(row.updated_at, atMs)?.ms)
    .filter((value): value is number => value !== undefined)
  return {
    cursors: rows.length,
    keylessCursors: keyless.length,
    keylessIdleMaxMs: idle.length ? Math.max(...idle) : null,
  }
}

export async function recordBriefInjection(
  input: BriefInjectionInput,
  dependencies: { database?: Database; now?: () => string; machine?: () => string } = {},
): Promise<BriefInjection> {
  if (!input.sessionId) throw new Error('session id is required')
  if (!SESSION_START_SOURCES.includes(input.source)) throw new Error('invalid SessionStart source')
  wholeNonnegative(input.bytes, 'bytes')
  wholeNonnegative(input.lines, 'lines')
  wholeNonnegative(input.chars, 'chars')
  const database = dependencies.database ?? db(true)
  const at = (dependencies.now ?? nowIso)()
  const cursors = await openSessionFlowsInMemberSpaces(database, input.sessionId)
  const facts = briefInjectionCursorFacts(cursors, Date.parse(at))
  const row: BriefInjection = {
    ...input,
    id: newRecordId(),
    at,
    ...facts,
    overCap: input.chars > SESSION_START_CONTEXT_MAX_CHARS,
  }
  writeTransaction(() => {
    database
      .query(
        `INSERT INTO brief_injection
          (record_id,session_id,at,source,bytes,lines,cursors,keyless_cursors,keyless_idle_max_ms,over_cap)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        row.id,
        row.sessionId,
        row.at,
        row.source,
        row.bytes,
        row.lines,
        row.cursors,
        row.keylessCursors,
        row.keylessIdleMaxMs,
        row.overCap ? 1 : 0,
      )
    const payload = stringifyOutboxPayload(
      'brief_injection',
      buildBriefInjectionPayload(row, (dependencies.machine ?? machineId)(), row.at),
    )
    insertOutboxRow(database, {
      recordId: newRecordId(),
      kind: 'brief_injection',
      rowId: row.id,
      payload,
      createdAt: row.at,
    })
  }, database)
  return row
}
