export type DocHeading = { id: string; title: string }

export function headingId(title: string): string {
  const slug = title
    .trim()
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
  return slug || 'section'
}

function fenceOpen(line: string): { char: string; length: number } | null {
  const match = /^( {0,3})([`~]{3,})/.exec(line)
  if (!match) return null
  return { char: match[2]![0]!, length: match[2]!.length }
}

function fenceCloses(line: string, fence: { char: string; length: number }): boolean {
  const match = /^( {0,3})([`~]{3,})\s*$/.exec(line)
  return Boolean(match && match[2]![0] === fence.char && match[2]!.length >= fence.length)
}

function atxSecondLevelTitle(line: string): string | null {
  if (/^(?: {4}|\t)/.test(line)) return null
  const match = /^ {0,3}##[ \t]+(.+?)\s*$/.exec(line)
  if (!match) return null
  const title = match[1]!.replace(/\s+#+\s*$/, '').trim()
  return title || null
}

function uniqueHeadingId(title: string, seen: Map<string, number>): string {
  const base = headingId(title)
  const count = seen.get(base) ?? 0
  seen.set(base, count + 1)
  return count === 0 ? base : `${base}-${count + 1}`
}

export function leadingFrontmatterEndLine(lines: string[]): number {
  if (!/^---[ \t]*$/.test(lines[0] ?? '')) return 0
  const closingOffset = lines.slice(1).findIndex((line) => /^---[ \t]*$/.test(line))
  return closingOffset < 0 ? 0 : closingOffset + 2
}

function eachProseLine(body: string, visit: (line: string, lineNumber: number) => void) {
  let fence: { char: string; length: number } | null = null
  const lines = body.split(/\r?\n/)
  const frontmatterEndLine = leadingFrontmatterEndLine(lines)
  for (const [index, line] of lines.entries()) {
    if (index < frontmatterEndLine) continue
    if (fence) {
      if (fenceCloses(line, fence)) fence = null
      continue
    }
    const open = fenceOpen(line)
    if (open) {
      fence = open
      continue
    }
    visit(line, index + 1)
  }
}

/**
 * The id of each second-level heading keyed by its one-based source line, which the renderer
 * reads from the heading's position, so the id never depends on how often a render runs.
 */
export function secondLevelHeadingIdsByLine(body: string): ReadonlyMap<number, string> {
  const ids = new Map<number, string>()
  const seen = new Map<string, number>()
  eachProseLine(body, (line, lineNumber) => {
    const title = atxSecondLevelTitle(line)
    if (title) ids.set(lineNumber, uniqueHeadingId(title, seen))
  })
  return ids
}

/**
 * Second-level ATX headings in a markdown body, in document order. Fenced and
 * indented code is ignored; duplicate titles share the same id scheme the
 * renderer uses.
 */
export function secondLevelHeadings(body: string): DocHeading[] {
  const headings: DocHeading[] = []
  const seen = new Map<string, number>()
  eachProseLine(body, (line) => {
    const title = atxSecondLevelTitle(line)
    if (!title) return
    headings.push({ id: uniqueHeadingId(title, seen), title })
  })
  return headings
}
