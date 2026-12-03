// concern: workflow step catalogue floor settings
/** Validates scalar and sections settings attached to a step's floors. */

export function floorSettingErrors(item: Record<string, unknown>): string[] {
  const slug = String(item.slug ?? '')
  const errors: string[] = []
  if (item.requirePullRequest !== undefined && typeof item.requirePullRequest !== 'boolean')
    errors.push(`step "${slug}" requirePullRequest must be a boolean`)
  if (item.operatorRuling !== undefined && typeof item.operatorRuling !== 'boolean')
    errors.push(`step "${slug}" operatorRuling must be a boolean`)
  if (
    item.sections !== undefined &&
    (!Array.isArray(item.sections) ||
      item.sections.length === 0 ||
      item.sections.some((section) => typeof section !== 'string' || !section.trim()))
  )
    errors.push(`step "${slug}" sections must be a non-empty array of non-empty strings`)
  if (
    Array.isArray(item.sections) &&
    item.sections.length > 0 &&
    Array.isArray(item.deferrable) &&
    item.deferrable.includes('recorded-artifact')
  )
    errors.push(
      `step "${slug}" sections cannot be used with recorded-artifact in deferrable; remove recorded-artifact from deferrable`,
    )
  return errors
}
