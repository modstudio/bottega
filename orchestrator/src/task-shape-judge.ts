// concern: task-shape-judge
/** Judges the task, task comment or task document a tracker's tool is about to write. Pure over the tool name and input; the exempt teams, the override pass and the count arrive as ports. */
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import {
  refusedTaskDocument,
  type TaskDocumentViolation,
  type TaskDocumentWrite,
  TRACKER_DOCUMENT_TITLES,
  taskDocumentRefusal,
} from '../../shared/task-document-shape.ts'
import {
  isProseMirrorDocument,
  refusedTaskShape,
  TASK_TITLE_MAX,
  type TaskShapeViolation,
  taskShapeRefusal,
} from '../../shared/task-shape.ts'
import { withTaskWritingGuide } from '../../shared/task-writing-guide.ts'
import { resolveTrackerAgentActions } from '../../shared/tracker-actions.ts'
import { TASK_COMMENT_MAX, taskCommentRefusal, taskCommentRule } from '../../shared/write-shape.ts'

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

type DocumentTool = {
  /** The argument the tool writes a body under. */
  body: 'content' | 'body'
  create: boolean
  /** A tool that can name the document by its role, not its title: each role's document type. */
  kinds?: Readonly<Record<string, string>>
  /** A tool of a general document store: judged only for the calls that say they are task documents. */
  docType?: string
}

const WORKSPACE = resolveTrackerAgentActions('workspace-mcp')
const ARRAY = resolveTrackerAgentActions('array-mcp')
const CURSOR = resolveTrackerAgentActions('cursor-mcp')

const ARRAY_KINDS = { plan: 'plan', findings: 'research' }

/** The task document tools judged, on any MCP server, each with its own arguments. */
const DOCUMENT_TOOLS: Readonly<Record<string, DocumentTool>> = {
  [WORKSPACE.document!]: { body: 'content', create: true },
  [WORKSPACE['document-update']!]: { body: 'content', create: false },
  [ARRAY.document!]: { body: 'body', create: true, kinds: ARRAY_KINDS },
  task_setDocument: { body: 'body', create: false, kinds: ARRAY_KINDS },
  [CURSOR.document!]: { body: 'content', create: true, docType: 'task_doc' },
  [CURSOR['document-update']!]: { body: 'content', create: false, docType: 'task_doc' },
}

/** The comment tools judged, on any MCP server, each with the argument it writes a body under. */
const COMMENT_TOOLS: Readonly<Record<string, 'content' | 'body'>> = {
  [WORKSPACE.comment!]: 'content',
  [WORKSPACE['comment-update']!]: 'content',
  [CURSOR.comment!]: 'body',
  [CURSOR['comment-update']!]: 'body',
}

/** The hook matcher for those tools, so the tables above are the only list of them. */
export const TASK_WRITE_MATCHER = `^mcp__.+__(${[TASK_TOOLS, DOCUMENT_TOOLS, COMMENT_TOOLS].flatMap(Object.keys).join('|')})$`

/** A field sent in a form no shape rule can read, so the write is refused whole. */
type Unreadable = {
  code: 'task.title-shape' | 'task.description-shape' | 'task.document-shape'
  rule: string
  field: string
}

type TaskWrite = {
  write: { title?: string; body?: string | null }
  titleField: string
  unreadable: Unreadable[]
}

/** The title a call writes: a null one is empty, and a create that sends none writes an empty one. */
function writtenTitle(sent: unknown, create: boolean): unknown {
  if (sent === null) return ''
  return sent === undefined && create ? '' : sent
}

const unreadableTitle = (field: string): Unreadable => ({
  code: 'task.title-shape',
  rule: `'${field}' is not text`,
  field,
})

/** The body a call sends as markdown text, or why it is refused; neither for null or absent. */
function sentBody<Code extends Unreadable['code'] | 'task.comment-shape'>(
  input: Record<string, unknown>,
  field: string,
  code: Code,
  update: boolean,
): { body?: string; unreadable?: { code: Code; rule: string; field: string } } {
  const refused = (rule: string) => ({ unreadable: { code, rule, field } })
  // A patch's partial text is not the body, so nothing it sends is judged as one.
  if (update && input.find !== undefined && input.find !== null)
    return refused(`a find/replace patch leaves the whole '${field}' unread`)
  const sent = input[field]
  if (sent === undefined || sent === null) return {}
  if (typeof sent !== 'string') return refused(`'${field}' is not markdown text`)
  return isProseMirrorDocument(sent)
    ? refused(`'${field}' is a ProseMirror document, not markdown text`)
    : { body: sent }
}

/**
 * The fields one tool call writes: a create writes both, an update only those it sends. An
 * unrelated server's tool may share a name, so a call carrying neither argument writes no field.
 */
function taskWrite(toolName: string, input: Record<string, unknown>): TaskWrite | null {
  const tool = TASK_TOOLS[toolName.split('__').at(-1) ?? '']
  if (!tool) return null
  const write: TaskWrite['write'] = {}
  const unreadable: Unreadable[] = []

  const create = tool.create && (tool.title in input || 'description' in input)
  const title = writtenTitle(input[tool.title], create)
  if (typeof title === 'string') write.title = title
  else if (title !== undefined) unreadable.push(unreadableTitle(tool.title))

  const description = sentBody(input, 'description', 'task.description-shape', !tool.create)
  if (description.unreadable) unreadable.push(description.unreadable)
  else if (description.body !== undefined) write.body = description.body
  else if (create || input.description === null) write.body = null

  return { write, titleField: tool.title, unreadable }
}

type DocumentWrite = { write: TaskDocumentWrite; unreadable: Unreadable[] }

/** What a call says about the document's title and type: its title, or the role it names. */
function documentHeading(tool: DocumentTool, input: Record<string, unknown>): DocumentWrite {
  const write: TaskDocumentWrite = { tracker: true }
  const sends = 'title' in input || tool.body in input
  const title = writtenTitle(input.title, tool.create && sends)
  const unreadable =
    title === undefined || typeof title === 'string' ? [] : [unreadableTitle('title')]
  // Beside a role the title is free, so only the role types the document.
  // A create that names no role is typed by its title.
  const untyped = tool.create && (input.kind === undefined || input.kind === null)
  if (tool.kinds && !untyped) write.type = tool.kinds[String(input.kind)]
  else if (typeof title === 'string')
    Object.assign(write, { title, type: title, declaredType: input.type })
  return { write, unreadable }
}

/** A tracker document's type is its title or role; a create that sends no title writes an empty one. */
function documentWrite(toolName: string, input: Record<string, unknown>): DocumentWrite | null {
  const tool = DOCUMENT_TOOLS[toolName.split('__').at(-1) ?? '']
  if (!tool || (tool.docType && input.docType !== tool.docType)) return null
  const { write, unreadable } = documentHeading(tool, input)
  const content = sentBody(input, tool.body, 'task.document-shape', !tool.create)
  if (content.body !== undefined) write.body = content.body
  if (content.unreadable) unreadable.push(content.unreadable)
  return { write, unreadable }
}

type CommentWrite = { body?: string; subject: unknown; unreadable?: string }

/** The body one comment tool call writes; null for any other tool. */
function commentWrite(toolName: string, input: Record<string, unknown>): CommentWrite | null {
  const field = COMMENT_TOOLS[toolName.split('__').at(-1) ?? '']
  if (!field) return null
  const { body, unreadable } = sentBody(input, field, 'task.comment-shape', false)
  return {
    body,
    subject: input.task_id ?? input.entityId ?? input.id,
    unreadable: unreadable?.rule,
  }
}

type ViolationCode =
  | TaskShapeViolation['code']
  | TaskDocumentViolation['code']
  | 'task.comment-shape'

export type TaskShapeJudgePorts = {
  /** The team keys whose tasks the named MCP server's project exempts from the shape. */
  exemptTeams(server: string): readonly string[]
  /** True when a recorded override passes this code for this subject, spending it. */
  pass(code: ViolationCode, subject: { kind: string; id: string }): boolean
  remedy(code: ViolationCode, subject: { kind: string; id: string }): { kind: 'edit'; text: string }
  count(code: ViolationCode): void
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

const documentFix = (violation: TaskDocumentViolation): string =>
  violation.code === 'task.document-type'
    ? `call the tool again with 'title' as one of ${TRACKER_DOCUMENT_TITLES.join(', ')} (a task key may lead it), and no 'type' naming another`
    : "call the tool again with 'content' as markdown that keeps the document rules"

/** The exempt team a call names, by its `team`/`team_id` argument or its `<team>-<number>` task key. */
function exemptTeam(
  { team, team_id: teamId, id, task_id: taskId, entityId }: Record<string, unknown>,
  exempt: readonly string[],
): string | undefined {
  const names = (key: string, value: unknown) =>
    typeof value === 'string' &&
    value.startsWith(`${key}-`) &&
    /^\d+$/.test(value.slice(key.length + 1))
  return exempt.find(
    (key) =>
      team === key ||
      teamId === key ||
      names(key, id) ||
      names(key, taskId) ||
      names(key, entityId),
  )
}

/** An over-cap or unreadable comment, unless an override passes it. */
function commentFindings(comment: CommentWrite, ports: TaskShapeJudgePorts): string[] {
  const { body, unreadable } = comment
  const rule = unreadable ?? (body === undefined ? null : taskCommentRule(body))
  if (rule === null) return []
  const id = typeof comment.subject === 'string' ? comment.subject : rule
  if (ports.pass('task.comment-shape', { kind: 'task', id })) return []
  ports.count('task.comment-shape')
  const fix = `call the tool again with one event with pointers as markdown text of at most ${TASK_COMMENT_MAX} characters`
  const pass = { remedy: () => ports.remedy('task.comment-shape', { kind: 'task', id }) }
  return withTaskWritingGuide([taskCommentRefusal(rule, fix, pass)])
}

const unreadableFix = ({ code, field }: Unreadable): string =>
  code === 'task.title-shape'
    ? `call the tool again with '${field}' as one line of at most ${TASK_TITLE_MAX} characters`
    : `call the tool again and send the whole '${field}' field as markdown text`

/** One refusal for each field sent unreadable that no override passes. */
function unreadableFindings(
  unreadable: readonly Unreadable[],
  title: string | undefined,
  ports: TaskShapeJudgePorts,
): string[] {
  return unreadable.flatMap((violation) => {
    const { code, rule } = violation
    const subject = { kind: 'title', id: title ?? rule }
    if (ports.pass(code, subject)) return []
    ports.count(code)
    const pass = { remedy: () => ports.remedy(code, subject) }
    return code === 'task.document-shape'
      ? [taskDocumentRefusal({ code, rule }, unreadableFix(violation), pass)]
      : [taskShapeRefusal({ code, rule }, unreadableFix(violation), pass)]
  })
}

function taskFindings(task: TaskWrite, ports: TaskShapeJudgePorts): string[] {
  const { write, titleField, unreadable } = task
  const refused = refusedTaskShape(write, (code, subject) => ports.pass(code, subject))
  const findings = Array.from(refused, ({ violation, subject }) => {
    ports.count(violation.code)
    return taskShapeRefusal(violation, fix(violation, titleField), {
      remedy: (code) => ports.remedy(code, subject),
    })
  })
  return withTaskWritingGuide([...findings, ...unreadableFindings(unreadable, write.title, ports)])
}

function documentFindings(document: DocumentWrite, ports: TaskShapeJudgePorts): string[] {
  const { write, unreadable } = document
  const refused = refusedTaskDocument(write, (code, subject) => ports.pass(code, subject))
  const findings = Array.from(refused, ({ violation, subject }) => {
    ports.count(violation.code)
    return taskDocumentRefusal(violation, documentFix(violation), {
      remedy: (code) => ports.remedy(code, subject),
    })
  })
  return withTaskWritingGuide([...findings, ...unreadableFindings(unreadable, write.title, ports)])
}

/** The write one tool call makes, with how it is judged; null for any other tool. */
function judgedWrite(payload: unknown) {
  const { tool_name: name, tool_input: input } = (payload ?? {}) as Record<string, unknown>
  if (typeof name !== 'string' || !input || typeof input !== 'object') return null
  const args = input as Record<string, unknown>
  const server = name.split('__')[1] ?? ''
  const task = taskWrite(name, args)
  if (task)
    return { server, args, judge: (ports: TaskShapeJudgePorts) => taskFindings(task, ports) }
  const comment = commentWrite(name, args)
  if (comment)
    return { server, args, judge: (ports: TaskShapeJudgePorts) => commentFindings(comment, ports) }
  const document = documentWrite(name, args)
  return document
    ? { server, args, judge: (ports: TaskShapeJudgePorts) => documentFindings(document, ports) }
    : null
}

export function judgeTaskWrite(payload: unknown, ports: TaskShapeJudgePorts): TaskShapeJudgment {
  const parsed = judgedWrite(payload)
  if (!parsed)
    return {
      status: 'unchecked',
      findings: [],
      reason: 'not a task, comment or task document write',
    }

  const team = exemptTeam(parsed.args, ports.exemptTeams(parsed.server))
  if (team !== undefined)
    return {
      status: 'unchecked',
      findings: [],
      reason: `not judged: team ${team} is exempt (tracker.shapeExemptTeams)`,
    }

  const findings = parsed.judge(ports)
  return { status: findings.length ? 'refused' : 'ok', findings }
}
