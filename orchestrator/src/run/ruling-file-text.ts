// concern: ruling-file
/** Renders filed ruling text, titles, slugs, and the operator file-offer hint. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { conformingNoteText, NOTE_POINT_MAX, quotedInline } from '../../../shared/write-shape.ts'

function yamlLiteral(value: string): string {
  return `|\n${value
    .split('\n')
    .map((line) => `  ${line}`)
    .join('\n')}`
}

export function renderRulingFileText(input: {
  question: string
  ruling: string
  basis?: string | null
  answerer: string | null
  answererName: string | null
  runId: string | null
  runRecordId: string | null
  workflow?: { slug: string; mode: string; cursorId: number } | null
  taskKey: string | null
  date: string
  questionId: number
  questionRecordId: string
}): string {
  return [
    '---',
    `question_id: ${input.questionRecordId}`,
    `question_number: ${input.questionId}`,
    ...(input.runId === null && input.workflow
      ? [
          `workflow: ${input.workflow.slug}`,
          `workflow_mode: ${input.workflow.mode}`,
          `workflow_cursor: ${input.workflow.cursorId}`,
        ]
      : [`run: ${input.runRecordId}`, `run_number: ${input.runId}`]),
    `task: ${input.taskKey ?? 'none'}`,
    `date: ${input.date}`,
    `answerer: ${input.answerer ?? 'unknown'}`,
    `answerer_name: ${input.answererName ?? 'unknown'}`,
    `question: ${yamlLiteral(input.question)}`,
    `ruling: ${yamlLiteral(input.ruling)}`,
    ...(input.basis ? [`basis: ${yamlLiteral(input.basis)}`] : []),
    '---',
    '',
    'The recorded ruling is filed for demand delivery.',
  ].join('\n')
}

/** The note points at the recorded ruling, which keeps the full question and answer. */
export function renderCanonProposalNote(input: {
  questionId: number
  question: string
  ruling: string
}): string {
  const lead = `Canon proposal from ruling ${input.questionId}: `
  return conformingNoteText({
    point: `${lead}${quotedInline(shortRulingTitle(input.question), NOTE_POINT_MAX - lead.length)}`,
    evidence: `Full question and ruling: ${PLATFORM_SLUG} question ruling list, question ${input.questionId}.`,
    quoted: input.ruling,
  })
}

export function shortRulingTitle(question: string): string {
  const line = question.trim().split('\n', 1)[0]?.trim() ?? ''
  if (!line) return 'Ruling'
  return line.length > 80 ? `${line.slice(0, 77).trimEnd()}...` : line
}

export function rulingDocSlug(title: string, questionId: number): string {
  const suffix = `-q${questionId}`
  const budget = Math.max(1, 64 - suffix.length)
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, budget)
    .replace(/-+$/g, '')
  return `${base || 'ruling'}${suffix}`.slice(0, 64)
}

export function rulingFileHint(questionId: number): string {
  return `File this ruling: ${PLATFORM_SLUG} question ruling file ${questionId} --as doc|canon`
}

export function operatorAttributedRuling(input: {
  fromOperator: boolean
  channel?: string
}): boolean {
  return input.fromOperator || input.channel === 'ui'
}

export function rulingFileOfferLines(input: {
  questionIds: readonly number[]
  operatorAttributed: boolean
  json: boolean
}): string[] {
  if (input.json || !input.operatorAttributed) return []
  return input.questionIds.map(rulingFileHint)
}

export function filedDocRef(address: string, revisionNumber: number): string {
  return `${address}@${revisionNumber}`
}
