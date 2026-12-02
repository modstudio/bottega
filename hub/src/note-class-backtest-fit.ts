// concern: note class backtest fit and gate
/** Purely splits hand labels, fits per-class cutoffs, and evaluates the held-out gate. */

import { createHash } from 'node:crypto'
import { PLATFORM_SLUG } from '../../shared/brand.ts'

export const NOTE_CLASS_FALLBACK_CUTOFF = 0.8

export type NoteClassBacktestAnswer = { choice: string; confidence: number } | null

export type NoteClassBacktestRow = {
  recordId: string
  label: string
  candidate: NoteClassBacktestAnswer
  incumbent: NoteClassBacktestAnswer
}

type Comparison = { correct: number; total: number; rate: number | null }

export type NoteClassGateReport = {
  cutoffs: Record<string, number>
  unvalidated: string[]
  fit: number
  heldOut: number
  checks: {
    overallAccuracy: { pass: boolean; candidate: Comparison; incumbent: Comparison }
    noneFalsePositiveRate: {
      pass: boolean
      candidate: Comparison
      incumbent: Comparison
      allowedRate: number | null
    }
    incumbentDomainAgreement: { pass: boolean; candidate: Comparison; incumbent: Comparison }
    incumbentClassTruePositives: {
      pass: boolean
      classes: Array<{ class: string; candidate: number; incumbent: number; allowedLoss: number }>
    }
  }
}

export type NoteClassUnbiasedShare = {
  labeled: number
  missing: number
  classified: number
  share: number | null
  estimatedClassified: number | null
  actionableNotes: number
}

const comparison = (correct: number, total: number): Comparison => ({
  correct,
  total,
  rate: total === 0 ? null : correct / total,
})

export function noteClassUnbiasedShare(
  includedLabels: readonly string[],
  included: number,
  actionableNotes: number,
): NoteClassUnbiasedShare | null {
  if (included === 0) return null
  const classified = includedLabels.filter((label) => label !== 'none').length
  const share = includedLabels.length === 0 ? null : classified / includedLabels.length
  return {
    labeled: includedLabels.length,
    missing: included - includedLabels.length,
    classified,
    share,
    estimatedClassified: share === null ? null : share * actionableNotes,
    actionableNotes,
  }
}

export function splitNoteClassRows(
  rows: readonly NoteClassBacktestRow[],
  seed: string,
): { fit: NoteClassBacktestRow[]; heldOut: NoteClassBacktestRow[] } {
  const byLabel = new Map<string, NoteClassBacktestRow[]>()
  for (const row of rows) {
    const group = byLabel.get(row.label) ?? []
    group.push(row)
    byLabel.set(row.label, group)
  }
  const fit: NoteClassBacktestRow[] = []
  const heldOut: NoteClassBacktestRow[] = []
  for (const group of byLabel.values()) {
    const ordered = group
      .map((row) => ({
        row,
        hash: createHash('sha256').update(`${seed}:${row.recordId}`).digest('hex'),
      }))
      .sort(
        (left, right) =>
          left.hash.localeCompare(right.hash) ||
          left.row.recordId.localeCompare(right.row.recordId),
      )
      .map(({ row }) => row)
    fit.push(...ordered.slice(0, Math.floor(ordered.length / 2)))
    heldOut.push(...ordered.slice(Math.floor(ordered.length / 2)))
  }
  return { fit, heldOut }
}

export function fitNoteClassCutoff(
  rows: readonly NoteClassBacktestRow[],
  classCode: string,
): number {
  const answers = rows
    .filter(({ candidate }) => candidate?.choice === classCode)
    .map(({ label, candidate }) => ({ label, confidence: candidate!.confidence }))
  const thresholds = [...new Set(answers.map(({ confidence }) => confidence))].sort(
    (left, right) => left - right,
  )
  for (const threshold of thresholds) {
    const selected = answers.filter(({ confidence }) => confidence >= threshold)
    if (
      selected.length >= 5 &&
      selected.filter(({ label }) => label === classCode).length / selected.length >= 0.8
    )
      return Math.max(0.3, threshold)
  }
  return NOTE_CLASS_FALLBACK_CUTOFF
}

export function prediction(
  answer: NoteClassBacktestAnswer,
  classes: ReadonlySet<string>,
  cutoff: (classCode: string) => number,
): string {
  if (
    !answer ||
    answer.choice === 'none' ||
    !classes.has(answer.choice) ||
    answer.confidence < cutoff(answer.choice)
  )
    return 'none'
  return answer.choice
}

const fallbackCutoff = (): number => NOTE_CLASS_FALLBACK_CUTOFF

function gateChecks(
  heldOut: readonly NoteClassBacktestRow[],
  candidateClasses: ReadonlySet<string>,
  incumbentClasses: ReadonlySet<string>,
  cutoffs: Readonly<Record<string, number>>,
): NoteClassGateReport['checks'] {
  const evaluated = heldOut.map((row) => ({
    ...row,
    candidatePrediction: prediction(
      row.candidate,
      candidateClasses,
      (code) => cutoffs[code] ?? NOTE_CLASS_FALLBACK_CUTOFF,
    ),
    incumbentPrediction: prediction(row.incumbent, incumbentClasses, fallbackCutoff),
    incumbentLabel: incumbentClasses.has(row.label) ? row.label : 'none',
  }))
  const candidateOverall = comparison(
    evaluated.filter(({ candidatePrediction, label }) => candidatePrediction === label).length,
    evaluated.length,
  )
  const incumbentOverall = comparison(
    evaluated.filter(
      ({ incumbentPrediction, incumbentLabel }) => incumbentPrediction === incumbentLabel,
    ).length,
    evaluated.length,
  )
  const trueNone = evaluated.filter(({ label }) => label === 'none')
  const candidateNone = comparison(
    trueNone.filter(({ candidatePrediction }) => candidatePrediction !== 'none').length,
    trueNone.length,
  )
  const incumbentNone = comparison(
    trueNone.filter(({ incumbentPrediction }) => incumbentPrediction !== 'none').length,
    trueNone.length,
  )
  const incumbentDomain = evaluated.filter(
    ({ label }) => label === 'none' || incumbentClasses.has(label),
  )
  const candidateDomain = comparison(
    incumbentDomain.filter(({ candidatePrediction, label }) => candidatePrediction === label)
      .length,
    incumbentDomain.length,
  )
  const incumbentDomainResult = comparison(
    incumbentDomain.filter(({ incumbentPrediction, label }) => incumbentPrediction === label)
      .length,
    incumbentDomain.length,
  )
  const classTruePositives = [...incumbentClasses].sort().map((classCode) => ({
    class: classCode,
    candidate: evaluated.filter(
      ({ label, candidatePrediction }) => label === classCode && candidatePrediction === classCode,
    ).length,
    incumbent: evaluated.filter(
      ({ label, incumbentPrediction }) => label === classCode && incumbentPrediction === classCode,
    ).length,
    allowedLoss: 1,
  }))
  const allowedNoneRate = incumbentNone.rate === null ? null : incumbentNone.rate + 0.02
  return {
    overallAccuracy: {
      pass:
        candidateOverall.rate !== null &&
        incumbentOverall.rate !== null &&
        candidateOverall.rate > incumbentOverall.rate,
      candidate: candidateOverall,
      incumbent: incumbentOverall,
    },
    noneFalsePositiveRate: {
      pass:
        candidateNone.rate !== null &&
        allowedNoneRate !== null &&
        candidateNone.rate <= allowedNoneRate,
      candidate: candidateNone,
      incumbent: incumbentNone,
      allowedRate: allowedNoneRate,
    },
    incumbentDomainAgreement: {
      pass:
        candidateDomain.rate !== null &&
        incumbentDomainResult.rate !== null &&
        candidateDomain.rate >= incumbentDomainResult.rate,
      candidate: candidateDomain,
      incumbent: incumbentDomainResult,
    },
    incumbentClassTruePositives: {
      pass: classTruePositives.every(({ candidate, incumbent }) => candidate >= incumbent - 1),
      classes: classTruePositives,
    },
  }
}

export function fitAndGateNoteClass(input: {
  rows: readonly NoteClassBacktestRow[]
  seed: string
  candidateClasses: readonly string[]
  incumbentClasses: readonly string[]
}): NoteClassGateReport {
  if (input.rows.length < 20)
    throw new Error(
      `note_class backtest needs at least 20 hand labels (found ${input.rows.length}); record more with ${PLATFORM_SLUG} note class-label`,
    )
  const { fit, heldOut } = splitNoteClassRows(input.rows, input.seed)
  const candidateClassCodes = [...input.candidateClasses].sort()
  const cutoffs = Object.fromEntries(
    candidateClassCodes.map((classCode) => [classCode, fitNoteClassCutoff(fit, classCode)]),
  )
  const unvalidated = candidateClassCodes.filter(
    (classCode) => !fit.some(({ label }) => label === classCode),
  )
  const candidateClasses = new Set(input.candidateClasses)
  const incumbentClasses = new Set(input.incumbentClasses)
  return {
    cutoffs,
    unvalidated,
    fit: fit.length,
    heldOut: heldOut.length,
    checks: gateChecks(heldOut, candidateClasses, incumbentClasses, cutoffs),
  }
}
