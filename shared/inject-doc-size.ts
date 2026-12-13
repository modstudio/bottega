/** A single injected document should remain a rule-sized unit. */
export const MAX_INJECT_DOC_BYTES = 8 * 1024

/** True when a doc write is an inject document over the rule-sized limit; canon rows use canon budgets instead. */
export function isOversizedInject(input: {
  scope: string
  delivery: string | undefined
  body: string
}): boolean {
  if (input.scope === 'canon') return false
  if (input.delivery !== 'inject') return false
  return Buffer.byteLength(input.body) > MAX_INJECT_DOC_BYTES
}
