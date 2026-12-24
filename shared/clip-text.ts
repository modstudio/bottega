// concern: clip text
/** Cut text to `max` characters, marking the cut. */
export function clipText(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}
