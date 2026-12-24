import { PLATFORM_SLUG } from '../../shared/brand.ts'
import type { NoteAnchorWire } from '../../shared/note-anchor.ts'
import { notePoint } from '../../shared/note-point.ts'
import { conformingTaskDescription } from '../../shared/task-shape.ts'
import { conformingTaskComment } from '../../shared/write-shape.ts'

export type NotePromotionAnchor = Pick<
  NoteAnchorWire,
  'cwd' | 'branch' | 'commit' | 'run_record_id' | 'session_id'
>

export const PROMOTED_TASK_TITLE_REFUSAL = 'a promoted task needs a title stating its point'
export const HOSTED_PROMOTION_TITLE_REFUSAL = `${PROMOTED_TASK_TITLE_REFUSAL}; run \`${PLATFORM_SLUG} machine update\` and retry`

/** The refusal every creating promotion carries, so no surface can create a task titled by a note. */
export function promotionTitleRefusal(label: string): string {
  return `${PLATFORM_SLUG} note promote ${label} --title "<the point>"`
}

export function requiredPromotionTitle(
  supplied: string | undefined,
  refusal = PROMOTED_TASK_TITLE_REFUSAL,
): string {
  const title = (supplied ?? '').trim()
  if (!title) throw new Error(refusal)
  return title
}

function sightingLines(anchors: readonly NotePromotionAnchor[]): string[] {
  return anchors.map(
    (anchor, index) =>
      `Sighting ${index + 1}: cwd=${anchor.cwd}; branch=${anchor.branch ?? '-'}; commit=${anchor.commit ?? '-'}; run=${anchor.run_record_id ?? '-'}; session=${anchor.session_id ?? '-'}`,
  )
}

/** The evidence comment a promotion adds to a task that already exists, cut to the comment shape. */
export function notePromotionBody(
  label: string,
  text: string,
  sightings: number,
  anchors: readonly NotePromotionAnchor[],
): string {
  const full = `Note ${label} keeps the full text.`
  const lines = [`SIGHTINGS (${sightings})`, ...sightingLines(anchors)].join('\n')
  return conformingTaskComment(`${full}\n${notePoint(text)}\n\n${lines}`)
}

/** The description of the task a promotion creates, cut to the task shape; the note keeps the full text. */
export function notePromotionDescription(
  label: string,
  text: string,
  sightings: number,
  anchors: readonly NotePromotionAnchor[],
): string {
  return conformingTaskDescription({
    objective: text,
    criteria: 'The defect or gap the note describes is fixed and verified.',
    context: {
      lead: `Promoted from note ${label}, which keeps the full text. Sightings: ${sightings}.`,
      lines: sightingLines(anchors),
      omitted: (count) => `(${count} more on the note)`,
    },
  })
}
