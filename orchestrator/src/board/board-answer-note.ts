import { conformingNoteText, NOTE_POINT_MAX, quotedInline } from '../../../shared/write-shape.ts'
import { fileNote, hubNoteLabel } from '../mcp/hub-notes.ts'

export type AnswerNoteFiler = (
  input: { text: string; new: true },
  options: { cwd: string },
) => Promise<{ noteRecordId: string | null; noteLabel: string | null }>

/** The title is the point; the reply and who exchanged it are the evidence. */
export function acceptedAnswerNoteText(input: {
  title: string
  replyBody: string
  askerOrigin: string
  answererOrigin: string
}): string {
  return conformingNoteText({
    point: `Board answer: ${quotedInline(input.title, NOTE_POINT_MAX - 'Board answer: '.length)}`,
    evidence: `asked by ${input.askerOrigin}; answered by ${input.answererOrigin}`,
    quoted: input.replyBody,
  })
}

export const fileAcceptedAnswerNote: AnswerNoteFiler = (input, options) => fileNote(input, options)

export const resolveAcceptedAnswerNoteLabel = hubNoteLabel
