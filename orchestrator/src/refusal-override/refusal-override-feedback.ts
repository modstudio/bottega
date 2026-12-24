// concern: refusal-override feedback
/** Files the note a judged-wrong agent bypass owes, one note per code and a sighting after the first. Knows the note text, its marker and that filing is best-effort; must not know how a pass is decided or recorded. */
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { conformingNoteText } from '../../../shared/write-shape.ts'
import { fileNote, listHubNotes } from '../mcp/hub-notes.ts'
import { projectAt } from '../project/projects.ts'
import {
  decideRefusalOverrideFeedback,
  refusalOverrideFeedbackApplies,
} from './refusal-override-feedback-decision.ts'
import type { OverrideType, RefusalOverrideDisposition } from './refusal-override-vocabulary.ts'

/** The two note reads and writes feedback needs; a test injects its own. */
export type FeedbackNotePort = {
  list(project: string, cwd: string): Promise<{ label: string; text: string }[]>
  file(
    input: { text: string; project: string; same_as?: string; new?: boolean },
    cwd: string,
  ): Promise<unknown>
}

/** One recorded pass, as feedback sees it. */
export type FeedbackFacts = {
  code: string
  type: OverrideType
  disposition: RefusalOverrideDisposition
  reason: string
  subject: { kind: string; id: string }
  session: string | null
}

export const hubNotePort: FeedbackNotePort = {
  list: (project, cwd) => listHubNotes(project, { cwd }),
  file: (input, cwd) => fileNote(input, { cwd }),
}

const markerFor = (code: string) => `Refusal ${code} is bypassed as`

function noteText(facts: FeedbackFacts): string {
  return conformingNoteText({
    point: `${markerFor(facts.code)} ${facts.disposition} by agents`,
    evidence: `Session ${facts.session ?? 'unknown'}. Not established: whether the check is wrong or the change is the exception.`,
    quoted: `${facts.reason.replace(/\s+/g, ' ').trim()}\nsubject ${facts.subject.kind}:${facts.subject.id}`,
  })
}

/**
 * Files or adds a sighting to the note for a pass judged wrong or disproportionate. Best-effort: a
 * failure writes one stderr line and never reaches the caller.
 */
export async function fileRefusalOverrideFeedback(
  facts: FeedbackFacts,
  cwd: string = process.cwd(),
  port: FeedbackNotePort = hubNotePort,
): Promise<void> {
  if (!refusalOverrideFeedbackApplies(facts.type, facts.disposition)) return
  let project: string = PLATFORM_SLUG
  try {
    project = projectAt(cwd)?.name ?? project
    const marker = markerFor(facts.code)
    const found = (await port.list(project, cwd)).find((note) => note.text.includes(marker))
    const decision = decideRefusalOverrideFeedback({
      type: facts.type,
      disposition: facts.disposition,
      existing: found ? { number: found.label } : null,
    })
    if (decision.action === 'none') return
    const text = noteText(facts)
    await port.file(
      decision.action === 'file'
        ? { text, project, new: true }
        : { text, project, same_as: decision.note },
      cwd,
    )
  } catch (error) {
    const cause = (error instanceof Error ? error.message : String(error)).split('\n')[0]
    process.stderr.write(
      `override feedback not filed: ${cause}; file it with ${PLATFORM_SLUG} note new --project ${project}\n`,
    )
  }
}
