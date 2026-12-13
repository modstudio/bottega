// concern: override-rule
/** The one spelling of the permission rule that says who may pass a refusal code; Bottega reads these rules and no harness does. Must not know stores, settings rows or harness files. */

const PREFIX = 'Override('

/** The canonical permission rule that governs passing `code`. */
export function overrideRule(code: string): string {
  return `${PREFIX}${code})`
}

/** Whether a permission rule is an Override rule, which only Bottega reads. */
export function isOverrideRule(rule: string): boolean {
  return rule.startsWith(PREFIX) && rule.endsWith(')')
}

/** The refusal code an Override rule governs, or null for any other rule. */
export function overrideRuleCode(rule: string): string | null {
  return isOverrideRule(rule) ? rule.slice(PREFIX.length, -1) : null
}
