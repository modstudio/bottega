import {
  ANSWERER_KIND_VALUES,
  type AnswererKind,
  ASKED_VIA_VALUES,
  type AskedVia,
  QUESTION_DELIVERY_MODE_VALUES,
  QUESTION_DELIVERY_OUTCOME_VALUES,
  type QuestionDeliveryMode,
  type QuestionDeliveryOutcome,
} from '../../shared/question-vocabulary.ts'
import { db } from './db.ts'

const RULINGS_STALE_AFTER_KEY = 'rulings.stale_after'
const RULINGS_STALE_AFTER_DEFAULT = '1h'

const UNITS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }

function durationMs(value: string): number | null {
  const match = value.match(/^(\d+(?:\.\d+)?)([smhd])$/)
  return match ? Math.round(Number(match[1]) * UNITS[match[2]!]!) : null
}

export const DEFAULT_STATS_DAYS = 14
const FIVE_MINUTES_MS = 5 * 60_000
const ONE_HOUR_MS = 60 * 60_000

export type RulingMeasureQuestion = {
  question_record_id: string
  asked_at: string
  answered_at: string | null
  asked_via: AskedVia | null
  answerer_kind: AnswererKind | null
  overturned_at?: string | null
  closed_at?: string | null
}

export type RulingMeasureDelivery = {
  question_record_id: string
  mode: QuestionDeliveryMode
  outcome: QuestionDeliveryOutcome
}

type WaitSummary = {
  count: number
  median_ms: number | null
  p90_ms: number | null
  under_5_minutes: number
  under_1_hour: number
  over_1_hour: number
}

function percentile(sorted: number[], percentage: number): number | null {
  if (!sorted.length) return null
  if (percentage === 0.5 && sorted.length % 2 === 0) {
    const upper = sorted.length / 2
    return (sorted[upper - 1]! + sorted[upper]!) / 2
  }
  return sorted[Math.ceil(sorted.length * percentage) - 1]!
}

function summarizeWaits(waits: number[]): WaitSummary {
  const sorted = waits.toSorted((left, right) => left - right)
  return {
    count: sorted.length,
    median_ms: percentile(sorted, 0.5),
    p90_ms: percentile(sorted, 0.9),
    under_5_minutes: sorted.filter((wait) => wait < FIVE_MINUTES_MS).length,
    under_1_hour: sorted.filter((wait) => wait < ONE_HOUR_MS).length,
    over_1_hour: sorted.filter((wait) => wait > ONE_HOUR_MS).length,
  }
}

export function measureRulings(
  questionRows: RulingMeasureQuestion[],
  deliveryRows: RulingMeasureDelivery[],
  options: { now?: number; days?: number; staleAfterMs?: number } = {},
) {
  const now = options.now ?? Date.now()
  const days = options.days ?? DEFAULT_STATS_DAYS
  const staleAfterMs = options.staleAfterMs ?? ONE_HOUR_MS
  const startsAt = now - days * 86_400_000
  const questions = questionRows.filter((question) => {
    const askedAt = Date.parse(question.asked_at)
    return Number.isFinite(askedAt) && askedAt >= startsAt && askedAt <= now
  })
  const questionIds = new Set(questions.map((question) => question.question_record_id))
  const deliveries = deliveryRows.filter((row) => questionIds.has(row.question_record_id))
  const waits = questions.flatMap((question) => {
    if (question.answered_at == null) return []
    const wait = Date.parse(question.answered_at) - Date.parse(question.asked_at)
    return Number.isFinite(wait) && wait >= 0 ? [{ kind: question.answerer_kind, wait }] : []
  })
  const outcomes = Object.fromEntries(
    QUESTION_DELIVERY_MODE_VALUES.map((mode) => [
      mode,
      Object.fromEntries(
        QUESTION_DELIVERY_OUTCOME_VALUES.map((outcome) => [
          outcome,
          deliveries.filter((delivery) => delivery.mode === mode && delivery.outcome === outcome)
            .length,
        ]),
      ),
    ]),
  ) as Record<QuestionDeliveryMode, Record<QuestionDeliveryOutcome, number>>
  const stoppedQuestions = questions.filter((question) => question.asked_via === 'reply')
  const stoppedDelivery = stoppedQuestions.map((question) => {
    const delivered = (mode: QuestionDeliveryMode) =>
      deliveries.some(
        (delivery) =>
          delivery.question_record_id === question.question_record_id &&
          delivery.mode === mode &&
          delivery.outcome === 'delivered',
      )
    if (delivered('resume')) return 'resume'
    if (delivered('retry')) return 'retry'
    return 'undelivered'
  })
  const deliveredByResume = stoppedDelivery.filter((delivery) => delivery === 'resume').length
  const deliveredByRetry = stoppedDelivery.filter((delivery) => delivery === 'retry').length
  const undelivered = stoppedDelivery.filter((delivery) => delivery === 'undelivered').length
  const stoppedDelivered = deliveredByResume + deliveredByRetry
  const open = questions.filter(
    (question) => question.answered_at == null && question.closed_at == null,
  )
  const waitsFor = (kind: AnswererKind | null) =>
    summarizeWaits(waits.filter((item) => item.kind === kind).map((item) => item.wait))
  const knownAnswererWaits = Object.fromEntries(
    ANSWERER_KIND_VALUES.map((kind) => [kind, waitsFor(kind)]),
  ) as Record<AnswererKind, WaitSummary>
  const operatorSummary = knownAnswererWaits.operator
  const byAnswererKind = {
    ...knownAnswererWaits,
    unknown: waitsFor(null),
  }
  const byAskedVia = Object.fromEntries(
    ASKED_VIA_VALUES.map((via) => [
      via,
      questions.filter((question) => question.asked_via === via).length,
    ]),
  ) as Record<AskedVia, number>
  const inWindow = (value: string | null | undefined) => {
    if (value == null) return false
    const at = Date.parse(value)
    return Number.isFinite(at) && at >= startsAt && at <= now
  }
  const overturnSummary = (kind: 'operator' | 'agent') => {
    const answered = questions.filter(
      (question) => question.answered_at !== null && question.answerer_kind === kind,
    )
    const count = questions.filter(
      (question) => question.answerer_kind === kind && inWindow(question.overturned_at),
    ).length
    return { count, rate: answered.length ? count / answered.length : null }
  }
  const overturnByKind = {
    operator: overturnSummary('operator'),
    agent: overturnSummary('agent'),
  }
  const overturnCount = overturnByKind.operator.count + overturnByKind.agent.count
  const knownAnswered = questions.filter(
    (question) =>
      question.answered_at !== null &&
      (question.answerer_kind === 'operator' || question.answerer_kind === 'agent') &&
      inWindow(question.asked_at),
  ).length

  return {
    window: {
      days,
      starts_at: new Date(startsAt).toISOString(),
      ends_at: new Date(now).toISOString(),
    },
    questions_asked: {
      total: questions.length,
      by_asked_via: {
        ...byAskedVia,
        unknown: questions.filter((question) => question.asked_via == null).length,
      },
    },
    answer_wait: {
      overall: summarizeWaits(waits.map((item) => item.wait)),
      by_answerer_kind: byAnswererKind,
    },
    delivery: {
      by_mode_and_outcome: outcomes,
      stopped_turn: {
        delivered: stoppedDelivered,
        resume: deliveredByResume,
        retry: deliveredByRetry,
        undelivered,
        resume_share: stoppedDelivery.length ? deliveredByResume / stoppedDelivery.length : null,
        retry_share: stoppedDelivery.length ? deliveredByRetry / stoppedDelivery.length : null,
      },
    },
    open: {
      count: open.length,
      older_than_stale: open.filter(
        (question) => now - Date.parse(question.asked_at) > staleAfterMs,
      ).length,
    },
    operator_answers: {
      count: operatorSummary.count,
      median_wait_ms: operatorSummary.median_ms,
    },
    overturns: {
      count: overturnCount,
      rate: knownAnswered ? overturnCount / knownAnswered : null,
      by_answerer_kind: overturnByKind,
    },
  }
}

export function rulingsStaleAfter(): string {
  const row = db()
    .query<{ value: string }, [string]>(`SELECT value FROM setting WHERE key = ?`)
    .get(RULINGS_STALE_AFTER_KEY)
  if (!row) return RULINGS_STALE_AFTER_DEFAULT
  try {
    const parsed = JSON.parse(row.value)
    if (typeof parsed === 'string' && durationMs(parsed) != null) return parsed
  } catch {
    /* stored as a bare duration */
  }
  return durationMs(row.value) != null ? row.value : RULINGS_STALE_AFTER_DEFAULT
}

export type OpenRuling = {
  question_id: number
  task_key: string | null
  session_id: string | null
  asked_at: string
  age: number
}

export function listOpenRulings(now = Date.now(), spaceId?: string): OpenRuling[] {
  const rows = db()
    .query<
      {
        question_id: number
        task_key: string | null
        session_id: string | null
        asked_at: string
      },
      string[]
    >(
      `SELECT number question_id, task_key, session_id, asked_at FROM question
      WHERE answered_at IS NULL AND closed_at IS NULL ${spaceId ? 'AND space_id=?' : ''}
      ORDER BY task_key IS NULL, task_key, number`,
    )
    .all(...(spaceId ? [spaceId] : []))
  return rows.map((row) => {
    const at = Date.parse(row.asked_at)
    return {
      question_id: row.question_id,
      task_key: row.task_key,
      session_id: row.session_id,
      asked_at: row.asked_at,
      age: Number.isFinite(at) ? Math.max(0, now - at) : 0,
    }
  })
}

export function rulingsPayload(now = Date.now(), spaceId?: string) {
  return { stale_after: rulingsStaleAfter(), questions: listOpenRulings(now, spaceId) }
}

export function rulingsStatsPayload(days = DEFAULT_STATS_DAYS, now = Date.now(), spaceId?: string) {
  const questionRows = db()
    .query<RulingMeasureQuestion, string[]>(
      `SELECT record_id question_record_id, asked_at, answered_at, asked_via, answerer_kind, overturned_at, closed_at FROM question ${spaceId ? 'WHERE space_id=?' : ''}`,
    )
    .all(...(spaceId ? [spaceId] : []))
  const deliveryRows = db()
    .query<RulingMeasureDelivery, string[]>(
      `SELECT q.record_id question_record_id,d.mode,d.outcome FROM question_delivery d
       JOIN question q ON q.record_id=d.question_record_id ${spaceId ? 'WHERE q.space_id=?' : ''}`,
    )
    .all(...(spaceId ? [spaceId] : []))
  const staleAfter = rulingsStaleAfter()
  return {
    stale_after: staleAfter,
    stats: measureRulings(questionRows, deliveryRows, {
      days,
      now,
      staleAfterMs: durationMs(staleAfter) ?? ONE_HOUR_MS,
    }),
  }
}
