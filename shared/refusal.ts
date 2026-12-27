// concern: refusal

export type RefusalRemedy = { kind: 'command'; argv: string[] } | { kind: 'edit'; text: string }

export type Refusal = {
  code: string
  condition: string
  remedies: readonly RefusalRemedy[]
}

/** Build a refusal with its stable code, keeping its condition separate from an optional remedy. */
export function refusal(
  code: string,
  condition: string,
  remedy?: RefusalRemedy | readonly RefusalRemedy[],
): Refusal {
  return {
    code,
    condition,
    remedies: Array.isArray(remedy) ? remedy : remedy ? [remedy as RefusalRemedy] : [],
  }
}

export function renderRemedy(remedy: RefusalRemedy): string {
  return remedy.kind === 'command' ? remedy.argv.join(' ') : remedy.text
}

/** Render one remedy as the "cleared by" line a refusal prints, for text that carries only a remedy. */
export function renderRemedyLine(remedy: RefusalRemedy): string {
  return `cleared by: ${renderRemedy(remedy)}`
}

/** Render the one operator-facing refusal form. */
export function renderRefusal(value: Refusal): string {
  return [value.condition, `refusal: ${value.code}`, ...value.remedies.map(renderRemedyLine)].join(
    '\n',
  )
}

/** Render a refusal on one line, joining every newline of the rendered form with "; ". */
export function renderRefusalLine(value: Refusal): string {
  return renderRefusal(value).replaceAll('\n', '; ')
}
