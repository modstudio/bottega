// concern: record-board-claims
/** Owns hosted board claims. Must not know HTTP or local stores. */

import type { SQL } from 'bun'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { LIFECYCLE_OPEN_STEP_STATUSES_SQL } from '../../../shared/lifecycle-stages.ts'
import { newRecordId } from '../../../shared/record/schema.ts'
import { nullableRecordIso, recordDate } from '../../../shared/record-timestamp.ts'
import {
  BOARD_CLAIM_DEFAULT_MS,
  CLAIM_CONFLICT,
  type ClaimCloseReason,
  type ClaimSubject,
  claimCloseReason,
  claimDurationRefusal,
  claimIsLive,
  claimNote,
  claimSubjectsConflict,
  claimTakeDecision,
  parseClaimSubject,
} from '../board/board-claim-policy.ts'
import { requireRealSession } from '../board/board-policy.ts'
import { requireOwnedHostedRunAndMachine } from './record-board-author.ts'
import {
  asBoardError,
  BOARD_CLAIMS_PAGE_LIMIT,
  type HostedBoardClaim,
  type HostedBoardPostInput,
  type HostedBoardTakeClaimInput,
  RecordBoardError,
} from './record-board-contract.ts'
import { postHostedBoardNoticeInTransaction } from './record-board-messages.ts'
import { resolveVisibleProjectId } from './record-board-project-resolution.ts'
import { hostedBoardActor } from './record-board-scope.ts'
import {
  type BoardTenant,
  boardUuidArray,
  isBoardClaimSubjectUniqueViolation,
  withBoardTenant,
} from './record-board-tx.ts'
import { encodeRecordCursor, type RecordCursor } from './record-cursor.ts'
import { TASK_FLOW_OPEN_STAGE_STATES_SQL } from './record-task-flow-contract.ts'

const HOSTED_OPEN_CURSOR_BOUND_SQL = `EXISTS (
  SELECT 1 FROM task_flow_stage stage
  WHERE claim.subject_kind='task'
    AND stage.project_id=claim.project_id
    AND stage.workflow_key=claim.subject_value
    AND stage.session_id=claim.holder_session
    AND stage.state IN (${TASK_FLOW_OPEN_STAGE_STATES_SQL})
  UNION ALL
  SELECT 1 FROM lifecycle_change c
  WHERE claim.subject_kind='task'
    AND c.project_id=claim.project_id AND c.task_key=claim.subject_value
    AND c.owner_session=claim.holder_session AND c.workflow_version_id IS NOT NULL AND c.outcome IS NULL
    AND (SELECT status FROM lifecycle_stage_attempt
         WHERE change_id=c.id AND space_id=c.space_id AND step IS NOT NULL
         ORDER BY created_at DESC,id DESC LIMIT 1) IN (${LIFECYCLE_OPEN_STEP_STATUSES_SQL})
)`

type ClaimRow = Record<string, unknown>

function hostedLive(row: ClaimRow, clock: number): boolean {
  return claimIsLive({
    closed: row.closed_at != null,
    lapsesAt: recordDate(row.lapses_at).getTime(),
    runStatus: null,
    now: clock,
    boundToOpenCursor: row.bound_to_open_cursor === true,
  })
}

async function previousIdsByClaim(tx: SQL, ids: string[]): Promise<Map<string, string[]>> {
  if (ids.length === 0) return new Map()
  const rows = (await tx`
    SELECT id, superseded_by_claim_id FROM board_claim
    WHERE superseded_by_claim_id = ANY(${boardUuidArray(tx, ids)})
    ORDER BY taken_at, id
  `) as Array<{ id: unknown; superseded_by_claim_id: unknown }>
  const grouped = new Map<string, string[]>()
  for (const row of rows) {
    const supersedingId = String(row.superseded_by_claim_id)
    const previous = grouped.get(supersedingId) ?? []
    previous.push(String(row.id))
    grouped.set(supersedingId, previous)
  }
  return grouped
}

function claimView(
  row: ClaimRow,
  clock: number,
  projectName: string,
  previousIds: ReadonlyMap<string, string[]>,
): HostedBoardClaim {
  return {
    id: String(row.id),
    project: projectName,
    subject: {
      kind: String(row.subject_kind) as ClaimSubject['kind'],
      value: String(row.subject_value),
    },
    holder: String(row.holder_user_id),
    holderSession: row.holder_session == null ? null : String(row.holder_session),
    note: row.note == null ? null : String(row.note),
    runId: row.run_id == null ? null : String(row.run_id),
    takenAt: nullableRecordIso(row.taken_at)!,
    renewedAt: nullableRecordIso(row.renewed_at)!,
    lapsesAt: nullableRecordIso(row.lapses_at)!,
    live: hostedLive(row, clock),
    closedAt: nullableRecordIso(row.closed_at),
    closeReason: row.close_reason == null ? null : String(row.close_reason),
    previousClaimIds: previousIds.get(String(row.id)) ?? [],
    supersededByClaimId:
      row.superseded_by_claim_id == null ? null : String(row.superseded_by_claim_id),
  }
}

async function claimViews(
  tx: SQL,
  rows: ClaimRow[],
  clock: number,
  projectName: string,
): Promise<HostedBoardClaim[]> {
  const previousIds = await previousIdsByClaim(
    tx,
    rows.map((row) => String(row.id)),
  )
  return rows.map((row) => claimView(row, clock, projectName, previousIds))
}

async function singleClaimView(
  tx: SQL,
  row: ClaimRow,
  clock: number,
  projectName: string,
): Promise<HostedBoardClaim> {
  return (await claimViews(tx, [row], clock, projectName))[0]!
}

async function loadClaim(tx: SQL, id: string): Promise<ClaimRow | null> {
  const rows = await tx`
    SELECT claim.*,
      ${tx.unsafe(HOSTED_OPEN_CURSOR_BOUND_SQL)} bound_to_open_cursor
    FROM board_claim claim WHERE claim.id=${id}::uuid
  `
  return rows[0] ? (rows[0] as ClaimRow) : null
}

async function closeClaimRows(
  tx: SQL,
  rows: ClaimRow[],
  at: string,
  reason: ClaimCloseReason,
): Promise<number> {
  let closed = 0
  for (const row of rows) {
    const updated = (await tx`
      UPDATE board_claim
      SET closed_at=${at}::timestamptz, close_reason=${reason}
      WHERE id=${String(row.id)}::uuid AND closed_at IS NULL
      RETURNING id
    `) as unknown[]
    closed += updated.length
  }
  return closed
}

async function projectNameById(tx: SQL, projectId: string): Promise<string> {
  const rows = await tx`SELECT name FROM project WHERE id=${projectId}::uuid`
  if (!rows[0]) throw new RecordBoardError(`unknown or invisible board project ${projectId}`, 400)
  return String(rows[0].name)
}

function sessionOrNull(value: string | null | undefined): string | null {
  const actor = hostedBoardActor(value)
  if (actor.kind === 'architect')
    asBoardError(() => requireRealSession(actor.session, 'hosted board claim'))
  return actor.session
}

async function tellHolder(
  tx: SQL,
  input: {
    userId: string
    projectId: string
    projectName: string
    claimId: string
    holderUserId: string
    holderSession: string | null
    title: string
    body: string
    authorSession: string | null
    clock: number
  },
): Promise<void> {
  if (!input.holderSession) return
  const notice: HostedBoardPostInput & { userId: string } = {
    id: newRecordId(),
    kind: 'notice',
    audience: `session:${input.holderSession}`,
    title: input.title,
    body: input.body,
    expiresAt: new Date(input.clock + 24 * 60 * 60 * 1000).toISOString(),
    authorSession: input.authorSession,
    userId: input.userId,
  }
  const posted = await postHostedBoardNoticeInTransaction(tx, notice, input.clock, {
    scopeProjectIds: [input.projectId],
    recipientUserIds: [input.holderUserId],
    claimId: input.claimId,
  })
  void posted
}

function takeOverlaps(
  open: ClaimRow[],
  subject: ClaimSubject,
  userId: string,
  session: string | null,
  clock: number,
): {
  exactHeld: ClaimRow | undefined
  conflicts: ClaimRow[]
  foreignLive: ClaimRow[]
  lapsedExact: ClaimRow[]
} {
  const overlaps = open.filter((row) =>
    claimSubjectsConflict(subject, {
      kind: String(row.subject_kind) as ClaimSubject['kind'],
      value: String(row.subject_value),
    }),
  )
  const exactHeld = overlaps.find(
    (row) =>
      hostedLive(row, clock) &&
      String(row.subject_kind) === subject.kind &&
      String(row.subject_value) === subject.value &&
      sameHostedClaimHolder(row, userId, session),
  )
  const conflicts = overlaps.filter((row) => !sameHostedClaimHolder(row, userId, session))
  const lapsedExact = overlaps.filter(
    (row) =>
      !hostedLive(row, clock) &&
      String(row.subject_kind) === subject.kind &&
      String(row.subject_value) === subject.value &&
      sameHostedClaimHolder(row, userId, session),
  )
  return {
    exactHeld,
    conflicts,
    foreignLive: conflicts.filter((row) => hostedLive(row, clock)),
    lapsedExact,
  }
}

function sameHostedClaimHolder(row: ClaimRow, userId: string, session: string | null): boolean {
  return (
    String(row.holder_user_id) === userId &&
    (row.holder_session == null ? null : String(row.holder_session)) === session
  )
}

function claimHolderRemedy(row: ClaimRow): string {
  if (row.holder_session == null) return ` (held by operator user ${String(row.holder_user_id)})`
  const session = String(row.holder_session)
  return ` (held by user ${String(row.holder_user_id)} session ${session}; ask with ${PLATFORM_SLUG} board ask --audience session:${session}, or wait for lapse)`
}

function liveClaimRefusal(rows: ClaimRow[]): string {
  const details = rows.map((row) => {
    const holder =
      row.holder_session == null
        ? `operator user ${String(row.holder_user_id)}`
        : `user ${String(row.holder_user_id)} session ${String(row.holder_session)}`
    const ask =
      row.holder_session == null
        ? ''
        : `ask with ${PLATFORM_SLUG} board ask --audience session:${String(row.holder_session)}, `
    if (row.bound_to_open_cursor === true)
      return (
        `${holder}'s claim ${String(row.id)} follows that session's open workflow cursor on ${String(row.subject_value)} ` +
        `(${ask}the claim ends when the holder finishes or abandons that cursor)`
      )
    return (
      `${holder} holding claim ${String(row.id)} until ${nullableRecordIso(row.lapses_at)} ` +
      `(${ask}release claim ${String(row.id)}, or wait for lapse)`
    )
  })
  return `${CLAIM_CONFLICT} ${details.join('; ')}`
}

type ClaimTellKind = 'taken-over' | 'conflict-attempt'

function claimTellNotice(
  kind: ClaimTellKind,
  input: {
    userId: string
    actingSession: string | null
    subject: string
    project: string
    claimId: string
  },
): { title: string; body: string } {
  const actor = input.actingSession
    ? `Session ${input.actingSession}`
    : `Operator user ${input.userId}`
  if (kind === 'taken-over') {
    return {
      title: 'Claim taken over',
      body: `${actor} took over claim ${input.claimId} with ${input.subject} in ${input.project}.`,
    }
  }
  return {
    title: 'Conflicting claim attempt',
    body: `${actor} attempted to claim ${input.subject} in ${input.project}; it conflicts with claim ${input.claimId}.`,
  }
}

async function tellConflicts(
  tx: SQL,
  conflicts: ClaimRow[],
  input: BoardTenant & HostedBoardTakeClaimInput,
  projectId: string,
  session: string | null,
  clock: number,
  kind: ClaimTellKind,
): Promise<void> {
  for (const conflict of conflicts) {
    const copy = claimTellNotice(kind, {
      userId: input.userId,
      actingSession: session,
      subject: input.subject,
      project: input.project,
      claimId: String(conflict.id),
    })
    await tellHolder(tx, {
      userId: input.userId,
      projectId,
      projectName: input.project,
      claimId: String(conflict.id),
      holderUserId: String(conflict.holder_user_id),
      holderSession: conflict.holder_session == null ? null : String(conflict.holder_session),
      title: copy.title,
      body: copy.body,
      authorSession: session,
      clock,
    })
  }
}

async function supersedeClaims(
  tx: SQL,
  conflicts: ClaimRow[],
  linked: ClaimRow[],
  input: BoardTenant & HostedBoardTakeClaimInput,
  projectId: string,
  session: string | null,
  clock: number,
  now: string,
): Promise<void> {
  for (const conflict of [...conflicts, ...linked]) {
    const ended =
      claimCloseReason({
        closed: false,
        lapsesAt: recordDate(conflict.lapses_at).getTime(),
        runStatus: null,
        now: clock,
        boundToOpenCursor: conflict.bound_to_open_cursor === true,
      }) ?? 'taken-over'
    await tx`
      UPDATE board_claim
      SET closed_at=${now}::timestamptz,
          close_reason=${ended},
          superseded_by_claim_id=${input.id}::uuid
      WHERE id=${String(conflict.id)}::uuid
    `
  }
  await tellConflicts(tx, conflicts, input, projectId, session, clock, 'taken-over')
}

function differentRenewalTerms(
  row: ClaimRow,
  input: HostedBoardTakeClaimInput,
  duration: number,
  note: string | null | undefined,
): boolean {
  return (
    (input.durationMs !== undefined && Number(row.duration_ms) !== duration) ||
    (input.runId !== undefined && String(row.run_id ?? '') !== String(input.runId ?? '')) ||
    (note !== undefined && (row.note == null ? null : String(row.note)) !== note)
  )
}

type TakenClaim = HostedBoardClaim & { action: 'taken' | 'renewed' | 'taken-over' }
type TakeOutcome = TakenClaim | { refused: string }

export function taskClaimTakeRefusal(subject: ClaimSubject, ownsOpenStage: boolean): string | null {
  if (subject.kind !== 'task' || ownsOpenStage) return null
  return `task claims follow task cursors; run workflow compose … --arg key=${subject.value} instead`
}

export function crossUserTaskClaimTakeRefusal(input: {
  subject: ClaimSubject
  userId: string
  conflictingLiveClaims: readonly { holderUserId: string; holderSession: string | null }[]
}): string | null {
  if (input.subject.kind !== 'task') return null
  const conflict = input.conflictingLiveClaims.find((claim) => claim.holderUserId !== input.userId)
  if (!conflict) return null
  const holder = conflict.holderSession
    ? `user ${conflict.holderUserId} session ${conflict.holderSession}`
    : `operator user ${conflict.holderUserId}`
  return `task claim is held by ${holder}; that holder must abandon the cursor, or wait for the claim to lapse`
}

function takeRefused(outcome: TakeOutcome): outcome is { refused: string } {
  return 'refused' in outcome
}

export async function takeHostedBoardClaim(
  input: BoardTenant & HostedBoardTakeClaimInput,
): Promise<TakenClaim> {
  const subject = asBoardError(() => parseClaimSubject(input.subject))
  const note = asBoardError(() => claimNote(input.note))
  const duration = input.durationMs ?? BOARD_CLAIM_DEFAULT_MS
  const durationRefusal = claimDurationRefusal(duration)
  if (durationRefusal) throw new RecordBoardError(durationRefusal, 400)
  const session = sessionOrNull(input.holderSession)
  const attempt = (clock: number) =>
    withBoardTenant(input, true, (tx) =>
      takeClaimInTx(tx, input, subject, note, duration, session, clock),
    )
  const currentLive = () =>
    withBoardTenant(input, false, async (tx) => {
      const { exactHeld, foreignLive } = await readTakeOverlaps(
        tx,
        input,
        subject,
        session,
        Date.now(),
      )
      return [...(exactHeld ? [exactHeld] : []), ...foreignLive]
    })
  let outcome: TakeOutcome
  try {
    outcome = await attempt(Date.now())
  } catch (error) {
    if (!isBoardClaimSubjectUniqueViolation(error)) throw error
    const live = await currentLive()
    if (live.length) throw new RecordBoardError(liveClaimRefusal(live), 409)
    try {
      outcome = await attempt(Date.now())
    } catch (retryError) {
      if (!isBoardClaimSubjectUniqueViolation(retryError)) throw retryError
      const retryLive = await currentLive()
      throw new RecordBoardError(
        retryLive.length
          ? liveClaimRefusal(retryLive)
          : `${CLAIM_CONFLICT} the subject remains reserved by a non-live claim after retry; retry taking the claim`,
        409,
      )
    }
  }
  if (takeRefused(outcome)) throw new RecordBoardError(outcome.refused, 409)
  return outcome
}

async function replayExistingTake(
  tx: SQL,
  input: BoardTenant & HostedBoardTakeClaimInput,
  existing: ClaimRow,
  subject: ClaimSubject,
  session: string | null,
  clock: number,
): Promise<HostedBoardClaim & { action: 'taken' | 'renewed' | 'taken-over' }> {
  const name = await projectNameById(tx, String(existing.project_id))
  const sameSubject =
    String(existing.subject_kind) === subject.kind &&
    String(existing.subject_value) === subject.value &&
    sameHostedClaimHolder(existing, input.userId, session)
  if (!sameSubject) {
    throw new RecordBoardError(
      `board claim ${input.id} already exists with different content; mint a new id`,
      409,
    )
  }
  return {
    ...(await singleClaimView(tx, existing, clock, name)),
    action: hostedLive(existing, clock) ? 'renewed' : 'taken',
  }
}

async function renewOpenClaim(
  tx: SQL,
  input: BoardTenant & HostedBoardTakeClaimInput,
  exactHeld: ClaimRow,
  duration: number,
  note: string | null | undefined,
  clock: number,
): Promise<HostedBoardClaim & { action: 'renewed' }> {
  if (differentRenewalTerms(exactHeld, input, duration, note)) {
    throw new RecordBoardError(
      `claim ${String(exactHeld.id)} already holds this subject with different terms; release it and take it again`,
      409,
    )
  }
  const renewedAt = new Date(clock).toISOString()
  await tx`
    UPDATE board_claim
    SET renewed_at=${renewedAt}::timestamptz,
        lapses_at=${new Date(clock + Number(exactHeld.duration_ms)).toISOString()}::timestamptz
    WHERE id=${String(exactHeld.id)}::uuid
  `
  const row = await loadClaim(tx, String(exactHeld.id))
  return { ...(await singleClaimView(tx, row!, clock, input.project)), action: 'renewed' }
}

async function insertTakenClaim(
  tx: SQL,
  input: BoardTenant & HostedBoardTakeClaimInput,
  subject: ClaimSubject,
  note: string | null | undefined,
  duration: number,
  session: string | null,
  projectId: string,
  conflicts: ClaimRow[],
  linked: ClaimRow[],
  clock: number,
): Promise<HostedBoardClaim & { action: 'taken' | 'taken-over' }> {
  const now = new Date(clock).toISOString()
  await requireOwnedHostedRunAndMachine(tx, input.userId, {
    runId: input.runId,
    runField: 'runId',
  })
  await supersedeClaims(tx, conflicts, linked, input, projectId, session, clock, now)
  await tx`
    INSERT INTO board_claim (
      id, project_id, subject_kind, subject_value, holder_user_id, holder_session, note, run_id,
      duration_ms, taken_at, renewed_at, lapses_at
    ) VALUES (
      ${input.id}::uuid, ${projectId}::uuid, ${subject.kind}, ${subject.value},
      ${input.userId}::uuid, ${session}, ${note ?? null}, ${input.runId ?? null}::uuid,
      ${duration}, ${now}::timestamptz, ${now}::timestamptz,
      ${new Date(clock + duration).toISOString()}::timestamptz
    )
  `
  const row = await loadClaim(tx, input.id)
  return {
    ...(await singleClaimView(tx, row!, clock, input.project)),
    action: conflicts.length ? 'taken-over' : 'taken',
  }
}

async function readTakeOverlaps(
  tx: SQL,
  input: BoardTenant & HostedBoardTakeClaimInput,
  subject: ClaimSubject,
  session: string | null,
  clock: number,
) {
  const projectId = await resolveVisibleProjectId(tx, input.project, input.projectId)
  const open = (await tx`
    SELECT claim.*,
      ${tx.unsafe(HOSTED_OPEN_CURSOR_BOUND_SQL)} bound_to_open_cursor
    FROM board_claim claim WHERE claim.project_id=${projectId}::uuid AND claim.closed_at IS NULL
    ORDER BY taken_at, id
  `) as ClaimRow[]
  return { projectId, ...takeOverlaps(open, subject, input.userId, session, clock) }
}

async function takeClaimInTx(
  tx: SQL,
  input: BoardTenant & HostedBoardTakeClaimInput,
  subject: ClaimSubject,
  note: string | null | undefined,
  duration: number,
  session: string | null,
  clock: number,
): Promise<TakeOutcome> {
  const projectId = await resolveVisibleProjectId(tx, input.project, input.projectId)
  const ownedOpenStage =
    subject.kind === 'task' && session
      ? Boolean(
          (
            await tx`
              SELECT 1 FROM task_flow_stage
              WHERE project_id=${projectId}::uuid
                AND workflow_key=${subject.value}
                AND session_id=${session}
                AND state IN (${tx.unsafe(TASK_FLOW_OPEN_STAGE_STATES_SQL)})
              UNION ALL
              SELECT 1 FROM lifecycle_change c
              WHERE c.space_id=${input.spaceId}::uuid AND c.project_id=${projectId}::uuid
                AND c.task_key=${subject.value} AND c.owner_session=${session}
                AND c.workflow_version_id IS NOT NULL AND c.outcome IS NULL
                AND (SELECT status FROM lifecycle_stage_attempt
                     WHERE change_id=c.id AND space_id=c.space_id AND step IS NOT NULL
                     ORDER BY created_at DESC,id DESC LIMIT 1) IN (${tx.unsafe(LIFECYCLE_OPEN_STEP_STATUSES_SQL)})
              LIMIT 1
            `
          )[0],
        )
      : false
  const admissionRefusal = taskClaimTakeRefusal(subject, ownedOpenStage)
  if (admissionRefusal) throw new RecordBoardError(admissionRefusal, 400)
  const existing = await loadClaim(tx, input.id)
  if (existing) return replayExistingTake(tx, input, existing, subject, session, clock)
  const { exactHeld, conflicts, foreignLive, lapsedExact } = await readTakeOverlaps(
    tx,
    input,
    subject,
    session,
    clock,
  )
  const crossUserRefusal = crossUserTaskClaimTakeRefusal({
    subject,
    userId: input.userId,
    conflictingLiveClaims: foreignLive.map((row) => ({
      holderUserId: String(row.holder_user_id),
      holderSession: row.holder_session == null ? null : String(row.holder_session),
    })),
  })
  if (crossUserRefusal) throw new RecordBoardError(crossUserRefusal, 403)
  const decision = claimTakeDecision({
    sameHolderSameSubject: exactHeld !== undefined,
    conflictingClaim: conflicts.length > 0,
    foreignLiveConflict: foreignLive.length > 0,
    force: subject.kind === 'task',
    actorKind: subject.kind === 'task' ? 'operator' : 'architect',
  })
  if (decision === 'renew' && exactHeld)
    return renewOpenClaim(tx, input, exactHeld, duration, note, clock)
  if (decision === 'refuse') {
    await tellConflicts(tx, foreignLive, input, projectId, session, clock, 'conflict-attempt')
    return {
      refused: liveClaimRefusal(foreignLive),
    }
  }
  return insertTakenClaim(
    tx,
    input,
    subject,
    note,
    duration,
    session,
    projectId,
    decision === 'take-over' ? conflicts : [],
    lapsedExact,
    clock,
  )
}

export async function renewHostedBoardClaim(
  input: BoardTenant & { id: string; holderSession?: string | null },
): Promise<HostedBoardClaim> {
  const session = sessionOrNull(input.holderSession)
  const clock = Date.now()
  return withBoardTenant(input, false, async (tx) => {
    const row = await loadClaim(tx, input.id)
    if (!row) throw new RecordBoardError(`no board claim ${input.id}`, 404)
    if (!hostedLive(row, clock)) {
      throw new RecordBoardError(`claim ${input.id} is no longer live; take the subject again`, 400)
    }
    if (!sameHostedClaimHolder(row, input.userId, session)) {
      throw new RecordBoardError(
        `only the claim holder may renew claim ${input.id}${claimHolderRemedy(row)}`,
        403,
      )
    }
    const at = new Date(clock).toISOString()
    await tx`
      UPDATE board_claim
      SET renewed_at=${at}::timestamptz,
          lapses_at=${new Date(clock + Number(row.duration_ms)).toISOString()}::timestamptz
      WHERE id=${input.id}::uuid
    `
    const name = await projectNameById(tx, String(row.project_id))
    return singleClaimView(tx, (await loadClaim(tx, input.id))!, clock, name)
  })
}

export async function releaseHostedBoardClaim(
  input: BoardTenant & { id: string; holderSession?: string | null },
): Promise<HostedBoardClaim> {
  const session = sessionOrNull(input.holderSession)
  const clock = Date.now()
  return withBoardTenant(input, false, async (tx) => {
    const row = await loadClaim(tx, input.id)
    if (!row) throw new RecordBoardError(`no board claim ${input.id}`, 404)
    if (row.subject_kind === 'task')
      throw new RecordBoardError(
        `task claims follow task cursors; run workflow next to the end or workflow abandon for ${row.subject_value}`,
        400,
      )
    if (!hostedLive(row, clock))
      throw new RecordBoardError(`claim ${input.id} is no longer live`, 400)
    if (!sameHostedClaimHolder(row, input.userId, session)) {
      throw new RecordBoardError(
        `only the claim holder may release claim ${input.id}${claimHolderRemedy(row)}`,
        403,
      )
    }
    await closeClaimRows(tx, [row], new Date(clock).toISOString(), 'released')
    const name = await projectNameById(tx, String(row.project_id))
    return singleClaimView(tx, (await loadClaim(tx, input.id))!, clock, name)
  })
}

export async function listHostedBoardClaims(
  input: BoardTenant & {
    project: string
    projectId?: string | null
    openOnly?: boolean
    subjectKind?: 'task'
    subjectValues?: string[]
    holderSession?: string
    limit?: number
    after?: RecordCursor
  },
): Promise<{ claims: HostedBoardClaim[]; nextCursor: string | null }> {
  const clock = Date.now()
  return withBoardTenant(input, false, async (tx) => {
    const projectId = await resolveVisibleProjectId(tx, input.project, input.projectId)
    const subjectValues = input.subjectValues ?? []
    const subjectFilter =
      input.subjectKind && subjectValues.length
        ? tx`AND claim.subject_kind=${input.subjectKind}
             AND claim.subject_value=ANY(${tx.array(subjectValues, 'text')})`
        : tx``
    const holderFilter = input.holderSession
      ? tx`AND claim.holder_session=${input.holderSession}`
      : tx``
    const openFilter = input.openOnly ? tx`AND claim.closed_at IS NULL` : tx``
    const afterFilter = input.after
      ? tx`AND (claim.taken_at, claim.id) > (${input.after.at}::timestamptz, ${input.after.id}::uuid)`
      : tx``
    const limit = input.limit ?? BOARD_CLAIMS_PAGE_LIMIT
    const rows = (await tx`
      SELECT claim.*,
        ${tx.unsafe(HOSTED_OPEN_CURSOR_BOUND_SQL)} bound_to_open_cursor
      FROM board_claim claim
      WHERE claim.project_id=${projectId}::uuid
        ${subjectFilter}
        ${holderFilter}
        ${openFilter}
        ${afterFilter}
      ORDER BY claim.taken_at, claim.id
      LIMIT ${limit + 1}
    `) as ClaimRow[]
    const truncated = rows.length > limit
    const page = rows.slice(0, limit)
    const last = page.at(-1)
    return {
      claims: await claimViews(tx, page, clock, input.project),
      nextCursor:
        truncated && last
          ? encodeRecordCursor({
              at: nullableRecordIso(last.taken_at)!,
              id: String(last.id),
            })
          : null,
    }
  })
}

export async function releaseHostedBoardTaskClaims(
  input: BoardTenant & { project: string; projectId?: string | null; key: string },
): Promise<{ released: number }> {
  if (!input.key.trim()) throw new RecordBoardError('task key is required', 400)
  const clock = Date.now()
  return withBoardTenant(input, false, async (tx) => {
    const projectId = await resolveVisibleProjectId(tx, input.project, input.projectId)
    const rows = (await tx`
      SELECT claim.*,
        ${tx.unsafe(HOSTED_OPEN_CURSOR_BOUND_SQL)} bound_to_open_cursor
      FROM board_claim claim
      WHERE claim.project_id=${projectId}::uuid AND claim.subject_kind=${'task'} AND claim.subject_value=${input.key}
        AND claim.closed_at IS NULL
    `) as ClaimRow[]
    const foreignLive = rows.filter(
      (row) => String(row.holder_user_id) !== input.userId && hostedLive(row, clock),
    )
    if (foreignLive.length) {
      throw new RecordBoardError(liveClaimRefusal(foreignLive), 409)
    }
    const closable = rows.filter(
      (row) => String(row.holder_user_id) === input.userId || !hostedLive(row, clock),
    )
    await closeClaimRows(tx, closable, new Date(clock).toISOString(), 'task-closed')
    return { released: closable.length }
  })
}

export async function releaseHostedBoardSessionClaims(
  input: BoardTenant & { holderSession: string },
): Promise<{ released: number }> {
  if (!input.holderSession.trim()) throw new RecordBoardError('holder session is required', 400)
  const clock = Date.now()
  return withBoardTenant(input, false, async (tx) => {
    const rows = (await tx`
      SELECT claim.*,
        ${tx.unsafe(HOSTED_OPEN_CURSOR_BOUND_SQL)} bound_to_open_cursor
      FROM board_claim claim
      WHERE claim.holder_session=${input.holderSession}
        AND claim.holder_user_id=${input.userId}::uuid
        AND claim.closed_at IS NULL
    `) as ClaimRow[]
    const closable = rows.filter((row) => hostedLive(row, clock))
    const released = await closeClaimRows(tx, closable, new Date(clock).toISOString(), 'released')
    return { released }
  })
}
