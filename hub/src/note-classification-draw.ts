// concern: note classification sample draw
/** Pure deterministic selection and blind/key projection for note_class labels. */

import { createHash } from 'node:crypto'
import { PLATFORM_SLUG } from '../../shared/brand.ts'

export type NoteClassAnswer = {
  record_id: string
  label: string
  text: string
  version: number
  choice: string
  confidence: number
}

export type NoteClassSampleOptions = {
  version: number
  seed: string
  perClass: number
  none: number
  include: readonly string[]
}

type NoteClassBlindRow = { label: string; text: string; class: '' }
type NoteClassKeyRow = {
  label: string
  choice: string
  confidence: number
  stratum: string
}

export type NoteClassSample = {
  blind: NoteClassBlindRow[]
  key: NoteClassKeyRow[]
}

function hash(seed: string, recordId: string): string {
  return createHash('sha256').update(`${seed}:${recordId}`).digest('hex')
}

function hashOrder(seed: string, rows: readonly NoteClassAnswer[]): NoteClassAnswer[] {
  return [...rows].sort((left, right) => {
    const compared = hash(seed, left.record_id).localeCompare(hash(seed, right.record_id))
    return compared || left.record_id.localeCompare(right.record_id)
  })
}

function classDraw(
  seed: string,
  rows: readonly NoteClassAnswer[],
  count: number,
): NoteClassAnswer[] {
  const target = Math.min(count, rows.length)
  if (target === 0) return []
  const ordered = hashOrder(seed, rows)
  const low = Math.min(...ordered.map(({ confidence }) => confidence))
  const high = Math.max(...ordered.map(({ confidence }) => confidence))
  const bins = Array.from({ length: count }, () => [] as NoteClassAnswer[])
  for (const row of ordered) {
    const index =
      high === low
        ? 0
        : Math.min(count - 1, Math.floor(((row.confidence - low) / (high - low)) * count))
    bins[index]!.push(row)
  }
  const selected = bins.flatMap((bin) => bin.slice(0, 1))
  const selectedIds = new Set(selected.map(({ record_id }) => record_id))
  for (const row of ordered) {
    if (selected.length >= target) break
    if (!selectedIds.has(row.record_id)) {
      selected.push(row)
      selectedIds.add(row.record_id)
    }
  }
  return selected
}

export function drawNoteClassSample(
  answers: readonly NoteClassAnswer[],
  options: NoteClassSampleOptions,
): NoteClassSample {
  const availableLabels = new Set(answers.map(({ label }) => label))
  const missingLabels = [...new Set(options.include.filter((label) => !availableLabels.has(label)))]
  if (missingLabels.length > 0)
    throw new Error(
      `cannot include labels without current note_class v${options.version} answers: ${missingLabels.join(', ')}; run ${PLATFORM_SLUG} note classify --version ${options.version} first`,
    )

  const selected = new Map<string, { answer: NoteClassAnswer; stratum: string }>()
  const classes = [
    ...new Set(answers.map(({ choice }) => choice).filter((choice) => choice !== 'none')),
  ].sort()
  for (const choice of classes) {
    const rows = answers.filter((answer) => answer.choice === choice)
    for (const answer of classDraw(options.seed, rows, options.perClass))
      selected.set(answer.record_id, { answer, stratum: choice })
  }
  for (const answer of hashOrder(
    options.seed,
    answers.filter(({ choice }) => choice === 'none'),
  ).slice(0, options.none))
    selected.set(answer.record_id, { answer, stratum: 'none' })

  const byLabel = new Map(answers.map((answer) => [answer.label, answer]))
  for (const label of options.include) {
    const answer = byLabel.get(label)
    if (answer && !selected.has(answer.record_id))
      selected.set(answer.record_id, { answer, stratum: 'include' })
  }

  const rows = [...selected.values()].sort((left, right) => {
    const compared = hash(options.seed, left.answer.record_id).localeCompare(
      hash(options.seed, right.answer.record_id),
    )
    return compared || left.answer.record_id.localeCompare(right.answer.record_id)
  })
  return {
    blind: rows.map(({ answer }) => ({ label: answer.label, text: answer.text, class: '' })),
    key: rows.map(({ answer, stratum }) => ({
      label: answer.label,
      choice: answer.choice,
      confidence: answer.confidence,
      stratum,
    })),
  }
}

export function noteClassSampleJson(sample: NoteClassSample): { blind: string; key: string } {
  return {
    blind: `${JSON.stringify(sample.blind, null, 2)}\n`,
    key: `${JSON.stringify(sample.key, null, 2)}\n`,
  }
}
