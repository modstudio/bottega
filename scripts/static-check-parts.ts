import { CHECK_LEGS, STATIC_PARTS } from './check-plan.ts'
import { staticCheckPlan, typecheckLegCheckName } from './static-check-plan.ts'

export const DEPENDENCY_AUDIT_CHECK = 'dependency audit'

export function staticCheckNames(): string[] {
  return [
    DEPENDENCY_AUDIT_CHECK,
    ...CHECK_LEGS.filter((leg) => leg.typecheck !== null).map(typecheckLegCheckName),
    ...staticCheckPlan().map(({ name }) => name),
  ]
}

export function staticPartCheckNames(part: keyof typeof STATIC_PARTS): readonly string[] {
  const { types, structure } = STATIC_PARTS
  const names = staticCheckNames()
  for (const name of structure) {
    if (!names.includes(name))
      throw new Error(`static structure part names unknown check ${name}; update STATIC_PARTS`)
  }
  if (part === 'types') return types
  if (part === 'structure') return structure
  const assigned = new Set([...types, ...structure])
  return names.filter((name) => !assigned.has(name))
}
