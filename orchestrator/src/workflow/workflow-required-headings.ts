// concern: workflows
/** Pure Markdown heading matching for workflow attached-text floors. */

function normalizedHeading(value: string): string {
  return value
    .trim()
    .replace(/[\p{P}\s]+$/gu, '')
    .trim()
    .toLocaleLowerCase()
}

function fenceMarker(line: string): { marker: '`' | '~'; length: number } | null {
  const match = line.match(/^ {0,3}(`{3,}|~{3,})/)
  if (!match) return null
  const fence = match[1]!
  return { marker: fence[0] as '`' | '~', length: fence.length }
}

export function missingRequiredHeadings(text: string, required: readonly string[]): string[] {
  const headings = new Set<string>()
  let fence: { marker: '`' | '~'; length: number } | null = null
  for (const line of text.split(/\r?\n/)) {
    const marker = fenceMarker(line)
    if (fence) {
      if (marker?.marker === fence.marker && marker.length >= fence.length) fence = null
      continue
    }
    if (marker) {
      fence = marker
      continue
    }
    const heading = line.match(/^ {0,3}#{1,6}(?:[ \t]+|$)(.*)$/)?.[1]
    if (heading !== undefined) headings.add(normalizedHeading(heading))
  }
  return required.filter((section) => !headings.has(normalizedHeading(section)))
}
