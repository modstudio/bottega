// concern: guard against workflow-name phase decisions outside the phase module

import * as ts from 'typescript'

const phaseModule = 'orchestrator/src/workflow/work-phase.ts'
const exceptions: Record<string, { count: number; reason: string }> = {
  'orchestrator/src/cli/args.ts': {
    count: 1,
    reason: 'The set lists CLI command names.',
  },
  'orchestrator/src/workflow/workflow-built-ins.ts': {
    count: 4,
    reason: 'Built-in seed metadata is keyed by workflow name.',
  },
  'orchestrator/src/workflow/workflow-child-service.ts': {
    count: 2,
    reason: 'Child start selects and composes legacy cursors by name.',
  },
  'hub/src/friction-report/queries.ts': {
    count: 1,
    reason: 'The notes denominator preserves the condition for legacy rows.',
  },
}

const name = `['"](?:plan-task|ship-task|fix-defect|explore)['"]`
const field = String.raw`(?:\b(?:\w+\.)*workflow(?:_slug|Slug)?(?:\.slug)?\b|\b(?:seed|w)\.slug\b)`
const taskWorkflowName = `['"](?:plan-task|ship-task|fix-defect)['"]`
const comparison = '(?:={2,3}|!={1,2}|<>)'
const namedDecision = new RegExp(
  [
    `${field}\\s*${comparison}\\s*${name}`,
    `${name}\\s*${comparison}\\s*${field}`,
    String.raw`(?:\b(?:WHERE|AND|OR)\s+|\.)${field}\s*=\s*${name}`,
    `${field}\\s+(?:NOT\\s+)?IN\\s*\\([^)]*${name}`,
    String.raw`\bworkflow(?:Slug|_slug)?:\s*${name}`,
    String.raw`\bnew\s+Set(?:<[^>]+>)?\s*\(\s*\[[^\]]*${name}[^\]]*\]`,
    String.raw`\[[^\]]*${name}[^\]]*\]\s*\.includes\(\s*${field}`,
    // These three names mean nothing but a workflow, so any comparison with one decides by it.
    `${comparison}\\s*${taskWorkflowName}`,
    // A name kept in a constant, a map, a list or a case is the same decision one step away.
    String.raw`\bconst\s+\w+(?:\s*:[^=\n]+)?\s*=\s*${name}`,
    `\\bcase\\s+${name}`,
    String.raw`\b\w+\s*:\s*${taskWorkflowName}`,
    String.raw`\[[^\]]*${taskWorkflowName}[^\]]*\]`,
    // Explore is also a lifecycle stage, so a longer list that holds it may be a list of stages.
    String.raw`\[\s*['"]explore['"]\s*,?\s*\]`,
    String.raw`\b(?:eq|ne|inArray|notInArray)\(\s*${field}\s*,\s*(?:\[\s*)?${name}`,
  ].join('|'),
  'gi',
)

function messageRanges(path: string, source: string): Array<readonly [number, number]> {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true)
  const ranges: Array<readonly [number, number]> = []
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isTemplateLiteralToken(node)) {
      // SQL can be a template fragment rather than a full SELECT.
      if (!/\b(?:SELECT|WHERE|JOIN|AND|OR|ON)\b/i.test(node.text))
        ranges.push([node.getStart(file), node.end])
    }
    node.forEachChild(visit)
  }
  visit(file)
  return ranges
}

export function workflowNameDecisions(path: string, source: string): string[] {
  if (path === phaseModule) return []
  const candidates = [...source.matchAll(namedDecision)]
  if (!candidates.length && !exceptions[path]) return []
  const messages = candidates.length ? messageRanges(path, source) : []
  const matches = candidates.filter(
    ({ index }) => !messages.some(([start, end]) => start < index && index < end),
  )
  const exception = exceptions[path]
  if (matches.length === (exception?.count ?? 0)) return []
  if (matches.length < (exception?.count ?? 0))
    return [`${path}: lower the workflow-name exception count. ${exception!.reason}`]
  return matches
    .slice(exception?.count ?? 0)
    .map(
      (match) =>
        `${path}: decide through workflow/work-phase.ts (${match[0].replace(/\s+/g, ' ').slice(0, 120)})`,
    )
}
