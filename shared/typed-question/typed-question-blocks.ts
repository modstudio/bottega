import { noulProbability } from './client.ts'
import { type TypedQuestionMetricRow, typedQuestionMetrics } from './typed-question-metrics.ts'
import type { TypedQuestionReportBlock } from './typed-question-render.ts'

/** One recorded answer as every concern's store returns it. */
export type TypedQuestionAnswerRow = {
  question_id: string
  question_version: number
  subject_kind: string
  subject_ref: string
  answer_json: string | null
  input_tokens: number | null
  latency_ms: number
  error: string | null
  model: string | null
}

/** What a concern knows about one question: how to label a subject, and its current threshold. */
export type TypedQuestionJudgment = {
  label: ((subjectRef: string, subjectKind: string) => boolean | null) | null
  threshold: number | null
  /**
   * For a question that suggests: what somebody answered about a suggested subject, or null when
   * nobody looked. When present, precision counts answered suggestions only.
   */
  answer?: (subjectRef: string) => boolean | null
}

/** Of the subjects at or above the threshold, how many were answered and how many confirmed. */
function suggestionCounts(
  answers: readonly TypedQuestionAnswerRow[],
  metricRows: readonly TypedQuestionMetricRow[],
  threshold: number,
  answerOf: (subjectRef: string) => boolean | null,
) {
  const suggested = new Set(
    answers
      .filter((_, index) => {
        const row = metricRows[index]!
        return row.error === null && row.probability !== null && row.probability >= threshold
      })
      .map((answer) => answer.subject_ref),
  )
  const given = [...suggested].map(answerOf)
  const judged = given.filter((value) => value !== null).length
  const confirmed = given.filter((value) => value === true).length
  return {
    judged,
    confirmed,
    notLookedAt: given.length - judged,
    precision: judged ? confirmed / judged : null,
  }
}

/** Group answers by question and version and measure each group; the caller supplies the outcomes. */
export function typedQuestionBlocks(
  rows: readonly TypedQuestionAnswerRow[],
  judgment: (questionId: string, questionVersion: number) => TypedQuestionJudgment,
): TypedQuestionReportBlock[] {
  const groups = Map.groupBy(rows, (row) =>
    JSON.stringify([row.question_id, row.question_version, row.subject_kind, row.model]),
  )
  return [...groups.values()].map((answers) => {
    const first = answers[0]!
    const {
      label,
      threshold,
      answer: answerOf,
    } = judgment(first.question_id, first.question_version)
    const metricRows: TypedQuestionMetricRow[] = answers.map((answer) => ({
      probability: answer.answer_json === null ? null : noulProbability(answer.answer_json),
      label: label ? label(answer.subject_ref, answer.subject_kind) : null,
      error: answer.error,
      latencyMs: answer.latency_ms,
      inputTokens: answer.input_tokens,
    }))
    const metrics = typedQuestionMetrics(metricRows, threshold)
    return {
      questionId: first.question_id,
      questionVersion: first.question_version,
      subjectKind: first.subject_kind,
      model: first.model,
      threshold,
      ...metrics,
      labeled: label ? metrics.labeled : null,
      pending: label ? metrics.pending : null,
      baseRate: label ? metrics.baseRate : null,
      auc: label ? metrics.auc : null,
      ...(answerOf && threshold !== null
        ? suggestionCounts(answers, metricRows, threshold, answerOf)
        : { judged: null, confirmed: null, notLookedAt: null }),
    }
  })
}

/** The `--days` option of every typed-question report, validated once. */
export function typedQuestionDays(option: string | undefined): number | undefined {
  if (option === undefined) return undefined
  const days = Number(option)
  if (!/^\d+$/.test(option) || !Number.isSafeInteger(days) || days < 1)
    throw new Error('--days must be a positive integer')
  return days
}
