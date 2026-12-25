// concern: task-shape-judge
/** Judges the title and description a tracker's task tool is about to write. Pure over the tool name and input; the exempt teams, the override pass and the count arrive as ports. */
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import {
  isProseMirrorDocument,
  refusedTaskShape,
  TASK_TITLE_MAX,
  type TaskShapeViolation,
  taskShapeRefusal,
} from '../../shared/task-shape.ts'
import { resolveTrackerAgentActions } from '../../shared/tracker-actions.ts'

/** The argument each tracker protocol's task tools write a title under. */
const TITLE_ARGUMENTS = {
  'workspace-mcp': 'summary',
  'cursor-mcp': 'title',
  'array-mcp': 'title',
} as const

/** The task tools judged, on any MCP server: each tracker protocol's create and update. */
const TASK_TOOLS: Readonly<Record<string, { title: string; create: boolean }>> = Object.fromEntries(
  Object.entries(TITLE_ARGUMENTS).flatMap(([protocol, title]) => {
    const actions = resolveTrackerAgentActions(protocol as keyof typeof TITLE_ARGUMENTS)
    return [
      [actions.create!, { title, create: true }],
      [actions.update!, { title, create: false }],
    ]
  }),
)

/** The hook matcher for those tools, so the table above is the only list of them. */
export const TASK_WRITE_MATCHER = `^mcp__.+__(${Object.keys(TASK_TOOLS).join('|')})$`

type TaskWrite = {
  write: { title?: string; body?: string | null }
  titleField: string
  unjudged: string[]
}

/** The title a call writes: a null one is empty, and a create that sends none writes an empty one. */
function writtenTitle(sent: unknown, create: boolean): unknown {
  if (sent === null) return ''
  return sent === undefined && create ? '' : sent
}

/**
 * The fields one tool call writes: a create writes both, an update only those it sends. An
 * unrelated server's tool may share a name, so a call carrying neither argument writes no field.
 */
function taskWrite(toolName: string, input: Record<string, unknown>): TaskWrite | null {
  const tool = TASK_TOOLS[toolName.split('__').at(-1) ?? '']
  if (!tool) return null
  const write: TaskWrite['write'] = {}
  const unjudged: string[] = []

  const create = tool.create && (tool.title in input || 'description' in input)
  const title = writtenTitle(input[tool.title], create)
  if (typeof title === 'string') write.title = title
  else if (title !== undefined) unjudged.push(`${tool.title} (not text)`)

  const description = input.description
  if (typeof description === 'string') {
    if (isProseMirrorDocument(description)) unjudged.push('description (a ProseMirror document)')
    else write.body = description
  } else if (description !== undefined && description !== null) {
    unjudged.push('description (not markdown text)')
  } else if (create || description === null) write.body = null

  if (!tool.create && input.find !== undefined) unjudged.push('description (a find/replace patch)')
  return { write, titleField: tool.title, unjudged }
}

export type TaskShapeJudgePorts = {
  /** The team keys whose tasks the named MCP server's project exempts from the shape. */
  exemptTeams(server: string): readonly string[]
  /** True when a recorded override passes this code for this subject, spending it. */
  pass(code: TaskShapeViolation['code'], subject: { kind: string; id: string }): boolean
  remedy(
    code: TaskShapeViolation['code'],
    subject: { kind: string; id: string },
  ): { kind: 'edit'; text: string }
  count(code: TaskShapeViolation['code']): void
}

export type TaskShapeJudgment = {
  status: 'ok' | 'refused' | 'unchecked'
  /** One rendered refusal for each rule the call breaks and no override passes. */
  findings: string[]
  reason?: string
}

const fix = (violation: TaskShapeViolation, titleField: string): string =>
  violation.code === 'task.title-shape'
    ? `call the tool again with '${titleField}' as one line of at most ${TASK_TITLE_MAX} characters`
    : `call the tool again with 'description' as markdown holding '## Objective' and '## Acceptance criteria' (see ${PLATFORM_SLUG} task new --help)`

/** The exempt team a call names, by its `team`/`team_id` argument or its `<team>-<number>` task key. */
function exemptTeam(
  { team, team_id: teamId, id }: Record<string, unknown>,
  exempt: readonly string[],
): string | undefined {
  return exempt.find(
    (key) =>
      team === key ||
      teamId === key ||
      (typeof id === 'string' &&
        id.startsWith(`${key}-`) &&
        /^\d+$/.test(id.slice(key.length + 1))),
  )
}

export function judgeTaskWrite(payload: unknown, ports: TaskShapeJudgePorts): TaskShapeJudgment {
  const { tool_name: name, tool_input: input } = (payload ?? {}) as Record<string, unknown>
  const parsed =
    typeof name === 'string' && input && typeof input === 'object'
      ? taskWrite(name, input as Record<string, unknown>)
      : null
  if (!parsed)
    return { status: 'unchecked', findings: [], reason: 'not a task create or update call' }

  const server = (name as string).split('__')[1] ?? ''
  const team = exemptTeam(input as Record<string, unknown>, ports.exemptTeams(server))
  if (team !== undefined)
    return {
      status: 'unchecked',
      findings: [],
      reason: `not judged: team ${team} is exempt (tracker.shapeExemptTeams)`,
    }

  const refused = refusedTaskShape(parsed.write, (code, subject) => ports.pass(code, subject))
  const findings = Array.from(refused, ({ violation, subject }) => {
    ports.count(violation.code)
    return taskShapeRefusal(violation, fix(violation, parsed.titleField), {
      remedy: (code) => ports.remedy(code, subject),
    })
  })
  if (findings.length) return { status: 'refused', findings }
  if (parsed.unjudged.length)
    return { status: 'unchecked', findings, reason: `not judged: ${parsed.unjudged.join(', ')}` }
  return { status: 'ok', findings }
}
