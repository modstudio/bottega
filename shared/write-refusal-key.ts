// concern: write refusal key
/** How a refused note, comment or report write is keyed where it is counted: a contention row whose key names the refusal code. */
export const WRITE_REFUSAL_KEY_PREFIX = 'write-gate:'

/** The line a refused write's message carries, so a caller recognizes the refusal by its code. */
export function refusalCodeLine(code: string): string {
  return `refusal: ${code}`
}

/** True when a failed note filing's message is one of the note write refusals. */
export function namesNoteRefusal(message: string): boolean {
  return /^.*refusal: note\.(text-shape|secret-text|prose)\b/m.test(message)
}
