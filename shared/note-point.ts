// concern: note point
/** The part of a note that lists and compares it: its first line. Pure, so every reader, the web bundle included, can import it. */

/** A note's lines, broken at every line terminator: the one splitter for its point and its shape. */
export function noteLines(text: string): string[] {
  return text.trim().split(/\r\n?|\n|\u2028|\u2029/)
}

export function notePoint(text: string): string {
  return noteLines(text)[0]!.trimEnd()
}
