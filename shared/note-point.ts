// concern: note point
/** The part of a note that lists and compares it: its first line. Pure, so every reader, the web bundle included, can import it. */
export function notePoint(text: string): string {
  return text.trim().split(/\r?\n/, 1)[0]!.trimEnd()
}
