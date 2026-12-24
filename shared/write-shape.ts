// concern: write shape
/** The one policy for note and task comment text: what breaks the shape, and how generated text is made to conform. Pure; knows no store, verb or override. */
import { redactSecretShaped } from './secret-shaped.ts'

export const NOTE_POINT_MAX = 200
export const NOTE_EVIDENCE_MAX = 1000
export const TASK_COMMENT_MAX = 1000

export const NOTE_SHAPE = `a point on the first line, at most ${NOTE_POINT_MAX} characters, then optional evidence after one blank line, at most ${NOTE_EVIDENCE_MAX} characters`

/** The rule a note's text breaks, or null when it conforms. */
export function noteShapeRule(text: string): string | null {
  const [point = '', ...rest] = text.trim().split(/\r\n?|\n|\u2028|\u2029/)
  if (!point.trim()) return 'a note must not be empty'
  if (point.trimEnd().length > NOTE_POINT_MAX)
    return `a note's point (its first line) is at most ${NOTE_POINT_MAX} characters (this one has ${point.trimEnd().length})`
  if (!rest.length) return null
  if (rest[0]!.trim() || !rest[1]?.trim())
    return "a note's evidence follows exactly one blank line after the point"
  const evidence = rest.slice(1).join('\n').length
  return evidence > NOTE_EVIDENCE_MAX
    ? `a note's evidence is at most ${NOTE_EVIDENCE_MAX} characters (this one has ${evidence})`
    : null
}

/** The rule a task comment breaks, or null when it conforms. */
export function taskCommentRule(body: string): string | null {
  return body.length > TASK_COMMENT_MAX
    ? `a task comment is at most ${TASK_COMMENT_MAX} characters (this one has ${body.length}); tables and reports are task documents`
    : null
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

/** Generated text never carries a credential shape: commit hashes are abbreviated and the rest withheld. */
function withoutSecrets(text: string): string {
  const abbreviated = text.replace(/\b[0-9a-f]{40}(?:[0-9a-f]{24})?\b/gi, (hash) =>
    hash.slice(0, 12),
  )
  return redactSecretShaped(abbreviated).text
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()

/** Someone's words inside generated text, on one line and as code, which the prose check does not judge. */
export function quotedInline(words: string, max: number): string {
  const line = oneLine(withoutSecrets(words)).replaceAll('`', "'")
  return `\`${clip(line, max - 2)}\``
}

const FENCE = '```'

/** A fenced quotation cut so that the whole block fits in `room` characters. */
function fenced(quoted: string, room: number): string {
  const body = withoutSecrets(quoted).trim().replaceAll(FENCE, "'''")
  const overhead = FENCE.length * 2 + 2
  return `${FENCE}\n${clip(body, room - overhead)}\n${FENCE}`
}

/** A generated comment made to conform: its own words, then any quoted text, cut to the limit. */
export function conformingTaskComment(text: string, quoted?: string): string {
  const lead = withoutSecrets(text)
  if (quoted === undefined) return clip(lead, TASK_COMMENT_MAX)
  const head = clip(lead, TASK_COMMENT_MAX - 100)
  return `${head}\n${fenced(quoted, TASK_COMMENT_MAX - head.length - 1)}`
}

/** A generated note made to conform: the point is cut at a word, and what does not fit it leads the evidence. */
export function conformingNoteText(input: {
  point: string
  evidence?: string
  quoted?: string
}): string {
  const whole = oneLine(withoutSecrets(input.point))
  let point = whole
  let overflow = ''
  if (whole.length > NOTE_POINT_MAX) {
    const space = whole.lastIndexOf(' ', NOTE_POINT_MAX)
    const cut = space > 0 ? space : NOTE_POINT_MAX
    point = whole.slice(0, cut).trimEnd()
    overflow = whole.slice(cut).trim()
  }
  const lead = [overflow, withoutSecrets(input.evidence ?? '').trim()].filter(Boolean).join('\n')
  const head = clip(lead, input.quoted === undefined ? NOTE_EVIDENCE_MAX : NOTE_EVIDENCE_MAX / 2)
  const room = NOTE_EVIDENCE_MAX - (head ? head.length + 1 : 0)
  const evidence = [head, input.quoted === undefined ? '' : fenced(input.quoted, room)]
    .filter(Boolean)
    .join('\n')
  return evidence ? `${point}\n\n${evidence}` : point
}
