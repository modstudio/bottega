// concern: docs MCP tool space entry
import type { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import {
  type CommandSpace,
  commandSpaces,
  withRequestedSpace,
} from '../../../shared/command-space.ts'

const toolSpaces: Readonly<Record<string, string | { use: CommandSpace }>> = {
  get_doc: 'doc get',
  get_doc_revision: { use: 'owner' },
  list_docs: 'doc list',
  list_doc_revisions: 'doc history',
  search_docs: 'doc search',
  set_doc: 'doc set',
  set_doc_status: 'doc status',
  remove_doc: 'doc rm',
  consume_doc: 'doc consume',
  list_subjects: 'doc subject list',
  add_subject: 'doc subject add',
  rename_subject: 'doc subject rename',
  define_subject: 'doc subject define',
  reorder_subjects: 'doc subject reorder',
  retire_subject: 'doc subject retire',
  list_config: 'config list',
  get_config: 'config get',
  set_config: 'config set',
  get_context: 'agent context show',
  set_context_item: 'agent context set',
  drop_context_item: 'agent context drop',
  clear_context: 'agent context clear',
  list_workflows: 'workflow list',
  queue_workflow_child: 'workflow queue',
  start_workflow_child: 'workflow start-child',
  compose_workflow: 'workflow compose',
  get_workflow_step: 'workflow step',
  attach_workflow_text: 'workflow attach',
  next_workflow_step: 'workflow next',
  await_workflow_ruling: 'workflow await',
  rule_workflow: 'workflow rule',
  handoff_workflow: 'workflow handoff',
  repin_workflow: 'workflow repin',
  abandon_workflow: 'workflow abandon',
  get_lens: { use: 'owner' },
  list_reviews: 'review list',
  get_review: 'review show',
  inspect_port_baseline: 'doc port baseline show',
  set_port_baseline: 'doc port baseline set',
  list_port_skips: 'doc port skip list',
  record_port_skip: 'doc port skip add',
  list_port_ledger_refs: 'doc port ref list',
  get_port_ledger_ref: 'doc port ref show',
  set_port_ledger_ref: 'doc port ref set',
  resolve_port_ledger_ref: 'doc port ref resolve',
  delete_erroneous_port_ledger_ref: 'doc port ref delete-error',
  list_port_doctrine: 'doc port doctrine list',
  add_port_doctrine_rule: 'doc port doctrine add',
  retire_port_doctrine_rule: 'doc port doctrine retire',
  board_post: 'board post',
  board_ask: 'board ask',
  board_reply: 'board reply',
  board_thread: 'board thread',
  board_accept: 'board accept',
  board_file_note: 'board file-note',
  board_read: 'board read',
  board_ack: 'board ack',
  board_status: 'board status',
  board_withdraw: 'board withdraw',
  board_suggestion_post: 'board suggestion post',
  board_suggestion_decline: 'board suggestion decline',
  board_claim_take: 'board claim take',
  board_claim_renew: 'board claim renew',
  board_claim_release: 'board claim release',
  board_claim_list: 'board claim list',
  board_claim_release_task: 'board claim release-task',
  answer_questions: 'question answer',
  list_open_questions: 'question inbox',
  file_ruling: 'question ruling file',
  overturn_ruling: 'question ruling overturn',
  relay_question: 'run relay',
  note: 'note new',
  file_issue: 'task new',
  list_projects: 'project list',
  project_brief: { use: 'owner' },
  search_code: 'doc code',
  setup_plan: 'machine setup plan',
  setup_apply: 'machine setup apply',
}

function toolSpace(name: string): CommandSpace {
  const entry = Object.hasOwn(toolSpaces, name) ? toolSpaces[name] : undefined
  const use = typeof entry === 'string' ? commandSpaces[entry] : entry?.use
  if (!use) throw new Error(`tool ${name} has no space declaration`)
  return use
}

function refuseSpace(name: string, schema: z.ZodObject) {
  const standard = schema['~standard']
  return {
    '~standard': {
      ...standard,
      validate(input: unknown) {
        if (typeof input === 'object' && input !== null && Object.hasOwn(input, 'space'))
          throw new Error(`${name} uses no space; retry without space`)
        return standard.validate(input)
      },
    },
  }
}

type Args = Record<string, unknown>
type Handler = (...args: never[]) => unknown
type Config = { inputSchema?: z.ZodObject | z.ZodRawShape }

const spaceInput = z.string().trim().min(1).optional().describe('space slug or id')

export function installMcpToolSpace(server: McpServer): void {
  const register = server.registerTool.bind(server) as (
    name: string,
    config: object,
    handler: Handler,
  ) => unknown
  server.registerTool = ((name: string, config: Config, handler: Handler) => {
    const use = toolSpace(name)
    const original = config.inputSchema
    const schema = original instanceof z.ZodObject ? original : z.object(original ?? {})
    if (Object.hasOwn(schema.shape, 'space'))
      throw new Error(`tool ${name} declares its own space input`)
    const inputSchema =
      use === 'none' ? refuseSpace(name, schema) : schema.extend({ space: spaceInput })
    return register(name, { ...config, inputSchema }, (input: Args, context: unknown) => {
      const { space, ...args } = input
      return withRequestedSpace(space as string | undefined, () =>
        original ? handler(args as never, context as never) : handler(context as never),
      )
    })
  }) as typeof server.registerTool
}
