// concern: guard against workflow-name phase decisions outside the phase module

const phaseModule = 'orchestrator/src/workflow/work-phase.ts'
const exceptions: Record<string, { count: number; reason: string }> = {
  'orchestrator/src/workflow/workflow-built-ins.ts': {
    count: 3,
    reason: 'Built-in seed metadata is keyed by workflow name.',
  },
  'orchestrator/src/workflow/workflow-child-service.ts': {
    count: 1,
    reason: 'Child start selects a legacy cursor for legacy composition.',
  },
  'hub/src/friction-report/queries.ts': {
    count: 1,
    reason: 'The notes denominator preserves the condition for legacy rows.',
  },
}

const name = String.raw`['"](?:plan-task|ship-task|fix-defect|explore)['"]`
const field = String.raw`(?:\b(?:\w+\.)*workflow(?:_slug|Slug)?(?:\.slug)?\b|\b(?:seed|w)\.slug\b)`
const comparison = String.raw`(?:={2,3}|!={1,2}|<>)`
const namedDecision = new RegExp(
  [
    `${field}\\s*${comparison}\\s*${name}`,
    `${name}\\s*${comparison}\\s*${field}`,
    String.raw`(?:\b(?:WHERE|AND|OR)\s+|\.)${field}\s*=\s*${name}`,
    `${field}\\s+(?:NOT\\s+)?IN\\s*\\([^)]*${name}`,
    String.raw`\bworkflow(?:Slug|_slug)?:\s*${name}`,
    String.raw`(?:\bnew\s+Set\s*\(\s*\[|\[)[^\]\n]*${name}[^\]\n]*\](?:\s*\.includes\(\s*${field}|\s*\))`,
  ].join('|'),
  'gi',
)

export function workflowNameDecisions(path: string, source: string): string[] {
  if (path === phaseModule) return []
  const matches = [...source.matchAll(namedDecision)]
  const exception = exceptions[path]
  if (matches.length === (exception?.count ?? 0)) return []
  if (matches.length < (exception?.count ?? 0))
    return [`${path}: lower the workflow-name exception count. ${exception!.reason}`]
  return matches
    .slice(exception?.count ?? 0)
    .map((match) => `${path}: decide through workflow/work-phase.ts (${match[0]})`)
}
