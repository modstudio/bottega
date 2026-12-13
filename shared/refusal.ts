// concern: refusal

export type RefusalRemedy = { kind: 'command'; argv: string[] } | { kind: 'edit'; text: string }

export type Refusal = {
  code?: string
  condition: string
  remedies: readonly RefusalRemedy[]
}

/** Build a coded refusal while keeping its condition separate from an optional remedy. */
export function refusal(
  code: string,
  condition: string,
  remedy?: RefusalRemedy | readonly RefusalRemedy[],
): Refusal {
  return {
    ...uncodedRefusal(condition, remedy),
    code,
  }
}

/** Build a refusal whose stable code has not been assigned yet. */
export function uncodedRefusal(
  condition: string,
  remedy?: RefusalRemedy | readonly RefusalRemedy[],
): Refusal {
  return {
    condition,
    remedies: Array.isArray(remedy) ? remedy : remedy ? [remedy as RefusalRemedy] : [],
  }
}

function renderRemedy(remedy: RefusalRemedy): string {
  return remedy.kind === 'command' ? remedy.argv.join(' ') : remedy.text
}

/** Render one remedy as the "cleared by" line a refusal prints, for text that carries only a remedy. */
export function renderRemedyLine(remedy: RefusalRemedy): string {
  return `cleared by: ${renderRemedy(remedy)}`
}

/** Render the one operator-facing refusal form. */
export function renderRefusal(value: Refusal): string {
  return [
    value.condition,
    ...(value.code ? [`refusal: ${value.code}`] : []),
    ...value.remedies.map(renderRemedyLine),
  ].join('\n')
}

/** Render a refusal on one line, joining every newline of the rendered form with "; ". */
export function renderRefusalLine(value: Refusal): string {
  return renderRefusal(value).replaceAll('\n', '; ')
}
