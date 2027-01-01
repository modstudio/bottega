// concern: cli
/** Registers workflow command adapters. Must not own workflow decisions. */

import { type Command, Option, type OptionValues } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { repeatable } from '../../../shared/cli-repeat-guard.ts'
import { LIFECYCLE_FLOW_KINDS } from '../../../shared/lifecycle-contract.ts'
import { addCommandSpaceHelp } from '../cli/command-space-help.ts'
import { db, writableDb } from '../database/db.ts'
import { applyContextMoment, workflowNextGatherFailure } from '../doc/context-moment-adapter.ts'
import { resolvedRulingPersonName } from '../run/ruling-attribution.ts'
import { resolveRunIdentifier } from '../run/run-identifier.ts'
import { workflowBackCommand } from '../workflow/workflow-back-command.ts'
import { forkCatalogueCommand } from '../workflow/workflow-catalogue-commands.ts'
import { classAuditCommand } from '../workflow/workflow-class-audit-command.ts'
import type { WorkflowCommandOptions, WorkflowPresentation } from '../workflow/workflow-commands.ts'
import { workflowNextContextMoment } from '../workflow/workflow-context-moment.ts'
import { convertWorkflowPlans } from '../workflow/workflow-convert.ts'
import { workflowCursorIdentityMap } from '../workflow/workflow-cursor-identity.ts'
import { cursorsCommand } from '../workflow/workflow-cursor-report.ts'
import {
  catalogueVersionsCommand,
  listWorkflowCommand,
  renderCheckCommand,
  showCatalogueCommand,
  showWorkflowCommand,
  workflowVersionsCommand,
} from '../workflow/workflow-definition-commands.ts'
import { RECORD_EVIDENCE_FLAG } from '../workflow/workflow-evidence-payload.ts'
import { handoffCommand } from '../workflow/workflow-handoff-command.ts'
import { registerWorkflowStepActionCommands } from '../workflow/workflow-step-action-commands.ts'
import { showWorkflowTextCommand } from '../workflow/workflow-text-commands.ts'
import { applyStepTextRestore, previewStepTextRestore } from '../workflow/workflow-text-restore.ts'
import { taskVerbDocumentPorts } from '../workflow/workflow-text-restore-documents.ts'
import { stepTextRecordPorts } from '../workflow/workflow-text-restore-record.ts'
import {
  hydrateCommand,
  importCommand,
  promoteTreeCommand,
} from '../workflow/workflow-tree-commands.ts'
import { workflowUncoveredCommand } from '../workflow/workflow-uncovered.ts'
import { collect, log, productArgv, rawArgv } from './support.ts'

const collectedOption = (flags: string, description: string) =>
  repeatable(new Option(flags, description).argParser(collect).default([]))

const localRunId = (input: string | number) => resolveRunIdentifier(db(), input)
const presentation: WorkflowPresentation = {
  log,
  error: (...values: unknown[]) => console.error(...values),
  setExitCode: (code: number) => {
    process.exitCode = code
  },
}

type WorkflowCommands = typeof import('../workflow/workflow-commands.ts')
type WorkflowCommandName = {
  [Name in keyof WorkflowCommands]: WorkflowCommands[Name] extends (...args: never[]) => unknown
    ? Name
    : never
}[keyof WorkflowCommands]
const lazyWorkflowCommand =
  <Name extends WorkflowCommandName>(name: Name) =>
  async (
    ...args: Parameters<WorkflowCommands[Name]>
  ): Promise<Awaited<ReturnType<WorkflowCommands[Name]>>> => {
    const commands = await import('../workflow/workflow-commands.ts')
    return await (
      commands[name] as unknown as (
        ...values: Parameters<WorkflowCommands[Name]>
      ) => ReturnType<WorkflowCommands[Name]>
    )(...args)
  }

const abandonCommand = lazyWorkflowCommand('abandonCommand')
const attachCommand = lazyWorkflowCommand('attachCommand')
const awaitCommand = lazyWorkflowCommand('awaitCommand')
const composeCommand = lazyWorkflowCommand('composeCommand')
const flowTaskCommand = lazyWorkflowCommand('flowTaskCommand')
const execCommand = lazyWorkflowCommand('execCommand')
const forkWorkflowCommand = lazyWorkflowCommand('forkWorkflowCommand')
const nextCommand = lazyWorkflowCommand('nextCommand')
const probeCommand = lazyWorkflowCommand('probeCommand')
const promoteCatalogueCommand = lazyWorkflowCommand('promoteCatalogueCommand')
const promoteWorkflowCommand = lazyWorkflowCommand('promoteWorkflowCommand')
const queueChildCommand = lazyWorkflowCommand('queueChildCommand')
const recordEvidenceCommand = lazyWorkflowCommand('recordEvidenceCommand')
const repinCommand = lazyWorkflowCommand('repinCommand')
const retireCatalogueCommand = lazyWorkflowCommand('retireCatalogueCommand')
const retireWorkflowCommand = lazyWorkflowCommand('retireWorkflowCommand')
const ruleCommand = lazyWorkflowCommand('ruleCommand')
const setCatalogueCommand = lazyWorkflowCommand('setCatalogueCommand')
const setWorkflowCommand = lazyWorkflowCommand('setWorkflowCommand')
const startChildCommand = lazyWorkflowCommand('startChildCommand')
const stepCommand = lazyWorkflowCommand('stepCommand')

const workflowPrint =
  (json: boolean, output: WorkflowPresentation) =>
  (value: unknown, line?: string): void =>
    output.log(json ? JSON.stringify(value) : (line ?? JSON.stringify(value, null, 2)))

const jsonOption = (command: Command) => command.option('--json', 'print JSON output')
const reasonOption = (command: Command) =>
  command.option('--reason <value>', 'record why this change is being made')
const authorOption = (command: Command) =>
  command.option('--author <value>', 'record who is making this change')
const promotionOptions = (command: Command) =>
  authorOption(command).option(
    '--from-operator',
    "record the user's override of landing-branch containment",
  )
const workflowArgv = (verb: string, args: string[], options: OptionValues) =>
  productArgv('workflow', [verb, ...args], options)
const promotionOperatorName = (fromOperator: boolean): string | null =>
  resolvedRulingPersonName(fromOperator)
const withPromotionOperator = (
  handlerOptions: WorkflowCommandOptions,
  options: OptionValues,
): WorkflowCommandOptions => ({
  ...handlerOptions,
  promotionOperatorName:
    handlerOptions.promotionOperatorName ?? promotionOperatorName(Boolean(options.fromOperator)),
})
type WorkflowRegistration = {
  workflow: Command
  workflowPresentation: WorkflowPresentation
  handlerOptions: WorkflowCommandOptions
  output(options: OptionValues): ReturnType<typeof workflowPrint>
}

async function applyNextContextMoment(
  input: Awaited<ReturnType<typeof nextCommand>>,
  json: boolean,
  handlerOptions: WorkflowCommandOptions,
  output: WorkflowPresentation,
): Promise<void> {
  try {
    await applyContextMoment(
      (handlerOptions.contextMomentGather ?? workflowNextContextMoment)(
        { ...input, workflowKey: input.taskKey },
        input.selfRulingQuestionNumber,
        input.selfRuling,
      ),
      json,
      output,
      handlerOptions.contextMomentPorts,
    )
  } catch (error) {
    const line = workflowNextGatherFailure(input.taskKey, input.cursorRecordId, error)
    if (json) output.error(line)
    else output.log(line)
  }
}

function workflowRegistration(
  program: Command,
  workflowPresentation: WorkflowPresentation = presentation,
  handlerOptions: WorkflowCommandOptions = {},
): WorkflowRegistration {
  const output = (options: OptionValues) =>
    workflowPrint(Boolean(options.json ?? handlerOptions.json), workflowPresentation)
  const workflow = program
    .command('workflow')
    .description('inspect and operate workflows and their cursors')
    .allowExcessArguments(true)
    .action(() => {
      throw new Error(
        `unknown: ${PLATFORM_SLUG} workflow. Try list | show | set | promote | retire | fork | versions | render-check | compose | step | attach | next | handoff | repin | dispatch | land | await | rule | abandon | back | cursors | probe | exec | hydrate | import | promote-tree`,
      )
    })
  return { workflow, workflowPresentation, handlerOptions, output }
}

function registerWorkflowDefinitions({
  workflow,
  workflowPresentation,
  output,
  handlerOptions,
}: WorkflowRegistration): void {
  jsonOption(
    workflow
      .command('uncovered')
      .description('report work performed without required workflow cursor coverage')
      .option('--days <value>', 'number of recent UTC days to include'),
  )
    .allowExcessArguments(false)
    .action((options) => workflowUncoveredCommand(options, workflowPresentation))

  jsonOption(
    workflow
      .command('list')
      .description('list workflow definitions')
      .option('--retired', 'include workflows whose only versions are retired'),
  )
    .allowExcessArguments(false)
    .action((options) =>
      listWorkflowCommand(output(options), handlerOptions, Boolean(options.retired)),
    )

  jsonOption(
    workflow
      .command('show <workflow>')
      .description('show a workflow definition')
      .option('--version <value>', 'show this workflow version'),
  )
    .allowExcessArguments(false)
    .action((slug, options) =>
      showWorkflowCommand(workflowArgv('show', [slug], options), output(options), handlerOptions),
    )

  jsonOption(
    authorOption(
      reasonOption(
        workflow
          .command('set <workflow>')
          .description('create a draft workflow version from a JSON file')
          .option('--file <value>', 'read the workflow definition from this file'),
      ),
    ),
  )
    .allowExcessArguments(false)
    .action((slug, options) =>
      setWorkflowCommand(workflowArgv('set', [slug], options), output(options)),
    )
}

function registerWorkflowVersions({
  workflow,
  workflowPresentation,
  handlerOptions,
  output,
}: WorkflowRegistration): void {
  for (const [verb, description] of [
    ['promote', 'promote a draft workflow version to production'],
    ['retire', 'retire a workflow version'],
  ] as const) {
    const command = reasonOption(
      workflow.command(`${verb} <workflow> <version>`).description(description),
    )
    jsonOption(verb === 'promote' ? promotionOptions(command) : authorOption(command))
      .allowExcessArguments(false)
      .action((slug, version, options) => {
        const argv = workflowArgv(verb, [slug, version], options)
        return verb === 'promote'
          ? promoteWorkflowCommand(
              argv,
              output(options),
              withPromotionOperator(handlerOptions, options),
            )
          : retireWorkflowCommand(argv, output(options))
      })
  }

  jsonOption(
    authorOption(
      reasonOption(
        workflow
          .command('fork <workflow>')
          .description('fork a workflow into a new draft version')
          .option('--from <value>', 'fork from this version'),
      ),
    ),
  )
    .allowExcessArguments(false)
    .action((slug, options) =>
      forkWorkflowCommand(workflowArgv('fork', [slug], options), output(options)),
    )

  jsonOption(workflow.command('versions <workflow>').description('list versions of a workflow'))
    .allowExcessArguments(false)
    .action((slug, options) =>
      workflowVersionsCommand(
        workflowArgv('versions', [slug], options),
        output(options),
        handlerOptions,
      ),
    )

  jsonOption(
    workflow.command('render-check').description('check every production workflow can render'),
  )
    .allowExcessArguments(false)
    .action(async (options) => renderCheckCommand(Boolean(options.json), workflowPresentation))
}

function registerFlowTask({ workflow, handlerOptions, output }: WorkflowRegistration): void {
  jsonOption(
    workflow
      .command('task <key>')
      .description("assign a task to this session's open flow and take its claim")
      .option('--cursor <value>', 'select an open flow by number')
      .option('--project <value>', 'select this registered project')
      .addOption(
        new Option('--kind <value>', 'record the kind of work')
          .choices([...LIFECYCLE_FLOW_KINDS])
          .default('feature'),
      ),
  )
    .allowExcessArguments(false)
    .addHelpText(
      'after',
      `
Example
  ${PLATFORM_SLUG} workflow task DEV-123 --cursor 42 --kind fix

Run from a registered project or pass --project. Use workflow cursors to find
your open flow. If several match, pass --cursor. If another session holds the
flow, run in the owner session. For a legacy cursor, use workflow compose.
Check an unknown key with task list and choose an open task if it is finished.
If the task already has open work, run the continuation command in the
refusal. If the flow has another task, select a flow without a task.
For a lost lease, follow the store's change show remedy. To retake a failed
claim, repeat workflow task with the same key and explicit flow number.`,
    )
    .action((key, options) =>
      flowTaskCommand(
        key,
        { project: options.project, cursor: options.cursor, kind: options.kind },
        output(options),
        handlerOptions,
      ),
    )
}

function registerWorkflowRendering({
  workflow,
  workflowPresentation,
  handlerOptions,
  output,
}: WorkflowRegistration): void {
  jsonOption(
    workflow
      .command('queue <child>')
      .description('line an epic child up for a session without opening a cursor')
      .requiredOption('--session <name>', 'session that will start the child')
      .requiredOption('--project <value>', 'registered project')
      .option('--off', 'release this queued child'),
  )
    .allowExcessArguments(false)
    .action((child, options) =>
      queueChildCommand(workflowArgv('queue', [child], options), output(options)),
    )

  jsonOption(
    workflow
      .command('start-child')
      .description('open the next inherited child cursor for an epic')
      .requiredOption('--cursor <value>', 'epic cursor')
      .requiredOption('--project <value>', 'registered project')
      .option('--task <child>', 'specific queued or Open child'),
  )
    .allowExcessArguments(false)
    .action((options) =>
      startChildCommand(workflowArgv('start-child', [], options), output(options)),
    )

  jsonOption(
    workflow
      .command('convert')
      .description(
        'list waiting plans in a flow project and optionally convert them after draining dispatch',
      )
      .requiredOption('--project <value>', 'registered project')
      .option('--apply', 'perform the listed conversions'),
  )
    .allowExcessArguments(false)
    .action((options) =>
      convertWorkflowPlans({ project: options.project, apply: options.apply, json: options.json }),
    )

  jsonOption(
    workflow
      .command('compose <workflow>')
      .description('compose a workflow for a project and create its cursor when ready')
      .option('--version <value>', 'compose this workflow version')
      .option('--catalogue-version <value>', 'compose with this step catalogue version')
      .option('--mode <value>', 'select this workflow mode')
      .option('--cursor <value>', 'select an open keyless workflow cursor to adopt')
      .option('--project <value>', 'compose for this registered project')
      .addOption(collectedOption('--arg <value>', 'supply a workflow argument as name=value'))
      .addOption(collectedOption('--autonomy <value>', 'override an autonomy scope')),
  )
    .allowExcessArguments(false)
    .action((slug, options) => {
      const argv = workflowArgv('compose', [slug], options)
      return composeCommand(
        argv,
        Boolean(options.json),
        output(options),
        workflowPresentation,
        handlerOptions,
      )
    })

  jsonOption(
    workflow
      .command('step [workflow] [step]')
      .description('render one workflow step by slug or position')
      .option('--version <value>', 'use this workflow version')
      .option('--catalogue-version <value>', 'use this step catalogue version')
      .option('--cursor <value>', 'select this workflow cursor')
      .option('--mode <value>', 'select this workflow mode')
      .option('--project <value>', 'select this registered project')
      .addOption(collectedOption('--arg <value>', 'supply a workflow argument as name=value'))
      .addOption(collectedOption('--autonomy <value>', 'override an autonomy scope')),
  )
    .allowExcessArguments(false)
    .action((slug, step, options) => {
      const args = [slug, step].filter((value): value is string => value !== undefined)
      return stepCommand(workflowArgv('step', args, options), output(options), handlerOptions)
    })
}

function registerWorkflowAdvancement({
  workflow,
  workflowPresentation,
  handlerOptions,
  output,
}: WorkflowRegistration): void {
  jsonOption(
    reasonOption(
      workflow
        .command('handoff <workflow>')
        .description(
          'close into a named workflow; change-bound sources require their stage exit fact, refused as workflow.stage-exit-unmet, with retry, resume, answer or compensate as the remedy',
        )
        .requiredOption('--cursor <value>', 'select this workflow cursor')
        .option('--mode <value>', 'select the target workflow mode')
        .option('--project <value>', 'select this registered project')
        .option('--gate <value>', 'cite a gate as floor evidence')
        .option('--run <value>', 'cite a run as floor evidence')
        .addOption(collectedOption('--artifact <value>', 'cite an artifact as floor evidence'))
        .option('--task <value>', 'cite a task as floor evidence')
        .addOption(
          collectedOption('--arg <value>', 'supply a target workflow argument as name=value'),
        ),
    ),
  )
    .allowExcessArguments(false)
    .action((slug, options) =>
      handoffCommand(workflowArgv('handoff', [slug], options), output(options), handlerOptions),
    )

  jsonOption(
    workflow
      .command('attach [workflow]')
      .description('attach text to the current workflow step')
      .option('--cursor <value>', 'select this workflow cursor')
      .option('--file <value>', 'read the text from this file instead of stdin')
      .option('--mode <value>', 'select this workflow mode')
      .option('--project <value>', 'select this registered project')
      .addOption(collectedOption('--arg <value>', 'supply a workflow argument as name=value')),
  )
    .allowExcessArguments(false)
    .action((slug, options) =>
      attachCommand(
        workflowArgv('attach', slug === undefined ? [] : [slug], options),
        output(options),
        handlerOptions,
        Boolean(options.json ?? handlerOptions.json),
        workflowPresentation.error,
      ),
    )

  jsonOption(
    workflow
      .command('next [workflow]')
      .description(
        'renew a bound change lease, then close and advance; change-bound steps require their stage exit fact, refused as workflow.stage-exit-unmet, with retry, resume, answer or compensate as the remedy',
      )
      .option('--cursor <value>', 'select this workflow cursor')
      .option('--mode <value>', 'select this workflow mode')
      .option('--project <value>', 'select this registered project')
      .option('--note <value>', 'record how the current step was completed')
      .option('--outcome <value>', 'record the current step outcome')
      .option('--question <value>', 'record the self-ruling question')
      .option('--self-ruling <value>', 'record the self-ruling answer')
      .option('--basis <value>', 'record the basis for a self-ruling')
      .option('--ruling <value>', 'cite a ruling as floor evidence')
      .option('--review <value>', 'cite a review as floor evidence')
      .option('--gate <value>', 'cite a gate as floor evidence')
      .option('--run <value>', 'cite a run as floor evidence')
      .addOption(collectedOption('--artifact <value>', 'cite an artifact as floor evidence'))
      .option('--class <value>', 'name the measured defect class')
      .option('--task <value>', 'cite a task as floor evidence')
      .option('--defer <value>', 'record deferred floor evidence')
      .option('--satisfies <value>', 'cite the floor this evidence satisfies')
      .addOption(collectedOption('--arg <value>', 'supply a workflow argument as name=value')),
  )
    .allowExcessArguments(false)
    .action((slug, options) => {
      const resolvedOptions =
        options.run === undefined ? options : { ...options, run: String(localRunId(options.run)) }
      return nextCommand(
        workflowArgv('next', slug === undefined ? [] : [slug], resolvedOptions),
        output(options),
        handlerOptions,
      ).then((moment) =>
        applyNextContextMoment(moment, Boolean(options.json), handlerOptions, workflowPresentation),
      )
    })
}

function registerWorkflowRulings({
  workflow,
  workflowPresentation,
  handlerOptions,
  output,
}: WorkflowRegistration): void {
  jsonOption(
    workflow
      .command('await [workflow]')
      .description('pause a workflow cursor for an external ruling')
      .option('--cursor <value>', 'select this workflow cursor')
      .option('--mode <value>', 'select this workflow mode')
      .option('--project <value>', 'select this registered project')
      .option('--question <value>', 'state the question that needs a ruling')
      .addOption(collectedOption('--arg <value>', 'supply a workflow argument as name=value')),
  )
    .allowExcessArguments(false)
    .action((slug, options) =>
      awaitCommand(
        workflowArgv('await', slug === undefined ? [] : [slug], options),
        output(options),
        handlerOptions,
      ),
    )

  jsonOption(
    workflow
      .command('rule [workflow]')
      .description('apply a ruling to a waiting workflow cursor')
      .option('--cursor <value>', 'select this workflow cursor')
      .option('--mode <value>', 'select this workflow mode')
      .option('--project <value>', 'select this registered project')
      .option('--ruling <value>', 'supply the ruling text')
      .option('--from-operator', 'mark the ruling as supplied by the operator')
      .option('--for-override <code>', 'bind the user ruling to the override code it was given for')
      .addOption(collectedOption('--arg <value>', 'supply a workflow argument as name=value')),
  )
    .allowExcessArguments(false)
    .action((slug, options) =>
      ruleCommand(
        workflowArgv('rule', slug === undefined ? [] : [slug], options),
        output(options),
        handlerOptions,
      ).then((moment) =>
        applyContextMoment(
          moment,
          Boolean(options.json),
          workflowPresentation,
          handlerOptions.contextMomentPorts,
        ),
      ),
    )
}

function registerWorkflowTextRestore(text: Command): void {
  text
    .command('restore')
    .description(
      'preview restoring step texts from their task document copies; --apply acts on a previewed list',
    )
    .option('--apply <list file>', 'restore and remove exactly the entries of a previewed list')
    .allowExcessArguments(false)
    .addHelpText(
      'after',
      [
        '',
        'The preview changes nothing in the record. It exports every task document beside a list file',
        'under the state directory, and prints the list path, counts and why each copy is kept.',
        'Applying removes a document only after its text reads back equal. Refusals:',
        '  A document that changed since the preview is kept: preview again.',
        '  An unreachable record stops the run: rerun when it is reachable.',
        `Example: ${PLATFORM_SLUG} workflow text restore`,
      ].join('\n'),
    )
    .action(async (options: { apply?: string }) => {
      const database = options.apply ? writableDb() : db()
      const ports = { documents: taskVerbDocumentPorts, record: stepTextRecordPorts(database) }
      log(
        options.apply
          ? await applyStepTextRestore(options.apply, ports)
          : await previewStepTextRestore(ports),
      )
    })
}

function registerWorkflowCursorAdmin({
  workflow,
  handlerOptions,
  output,
}: WorkflowRegistration): void {
  const text = workflow
    .command('text')
    .description('read and restore workflow text attachments')
    .action(() => {
      throw new Error(`unknown: ${PLATFORM_SLUG} workflow text. Try show or restore`)
    })
  registerWorkflowTextRestore(text)
  jsonOption(text.command('show <reference>').description('show a workflow text attachment'))
    .allowExcessArguments(false)
    .action(
      async (reference, options) =>
        await showWorkflowTextCommand(
          productArgv('workflow', ['text', 'show', reference], options),
          output(options),
        ),
    )
  const cursor = workflow.command('cursor').description('inspect workflow cursor identities')
  cursor
    .command('identity-map')
    .description('print numeric workflow cursor identities and their durable record ids as JSON')
    .allowExcessArguments(false)
    .action(async () => log(JSON.stringify(await workflowCursorIdentityMap(db()))))
  jsonOption(
    reasonOption(
      workflow
        .command('abandon [workflow]')
        .description('abandon an open workflow cursor')
        .option('--cursor <value>', 'select this workflow cursor')
        .option('--mode <value>', 'select this workflow mode')
        .option('--project <value>', 'select this registered project')
        .option(
          '--owner-session <value>',
          'abandon a cursor owned by another session by naming that session',
        )
        .addOption(collectedOption('--arg <value>', 'supply a workflow argument as name=value')),
    ),
  )
    .allowExcessArguments(false)
    .action((slug, options) =>
      abandonCommand(
        workflowArgv('abandon', slug === undefined ? [] : [slug], options),
        output(options),
        handlerOptions,
      ),
    )

  registerWorkflowBack(workflow.command('back <step>'), output)

  jsonOption(
    workflow
      .command('cursors')
      .description('list workflow cursors')
      .option('--session <value>', 'limit cursors to this session')
      .option('--project <value>', 'limit cursors to this registered project')
      .option('--all', 'include closed cursors'),
  )
    .allowExcessArguments(false)
    .action((options) => cursorsCommand(workflowArgv('cursors', [], options), output(options)))

  jsonOption(
    workflow
      .command('class-audit')
      .description('count note-promoted cursors that reached implement without class measurement')
      .requiredOption('--since <value>', 'include cursors created at or after this ISO date'),
  )
    .allowExcessArguments(false)
    .action((options) =>
      classAuditCommand(workflowArgv('class-audit', [], options), output(options)),
    )
}

function registerWorkflowBack(command: Command, output: WorkflowRegistration['output']): void {
  jsonOption(
    reasonOption(
      command
        .description('return an open flow to an earlier completed step to redo its work')
        .option('--cursor <value>', 'select the flow by number')
        .option('--project <value>', 'select the registered project'),
    ),
  )
    .allowExcessArguments(false)
    .addHelpText(
      'after',
      `
Example
  ${PLATFORM_SLUG} workflow back plan --cursor 42 --reason "New requirements"

Supply a nonblank --reason. Run from a registered project or pass --project.
Find a flow with workflow cursors and pass --cursor when several match.
For an old cursor, use workflow abandon and compose again.
For a finished or abandoned flow, use workflow compose to start a flow.
For a pending question, use workflow rule. For a current or later step,
use workflow next. If a step is outside the plan, skipped or never closed,
choose an earlier completed step from the refusal. Once this flow has landed,
finish it with workflow next. More work is a new round, which is unavailable.
If another session holds the flow, use that session or wait for its lease to end.`,
    )
    .action((step, options) => workflowBackCommand(step, options, output(options)))
}

function registerWorkflowRepin({ workflow, output }: WorkflowRegistration): void {
  jsonOption(
    reasonOption(
      workflow
        .command('repin')
        .description('re-point an open cursor to the current production workflow and catalogue')
        .requiredOption('--cursor <value>', 'select this workflow cursor')
        .option('--project <value>', 'select this registered project'),
    ),
  )
    .allowExcessArguments(false)
    .action((options) => repinCommand(workflowArgv('repin', [], options), output(options)))
}

function registerWorkflowChildCommands({
  workflow,
  workflowPresentation,
  handlerOptions,
  output,
}: WorkflowRegistration): void {
  for (const [verb, description, handler] of [
    ['probe', 'run and record a workflow probe command', probeCommand],
    ['exec', 'run and record a workflow execution command', execCommand],
  ] as const) {
    const child = workflow
      .command(`${verb} [command...]`)
      .description(description)
      .option('--cwd <value>', 'run the child command from this directory')
    // The receiving form of the exec hand-off is not an operator verb; it exists for the process that ran the child.
    if (verb === 'exec')
      child.addOption(
        new Option(
          RECORD_EVIDENCE_FLAG,
          'record the evidence payload read as JSON on stdin',
        ).hideHelp(),
      )
    jsonOption(child).action((commandArgs, options, command) => {
      const source = rawArgv(command)
      const argv = workflowChildArgv(verb, source, commandArgs)
      const childOptions = {
        ...handlerOptions,
        cwd: options.cwd ?? handlerOptions.cwd,
        json: options.json === undefined ? handlerOptions.json : Boolean(options.json),
      }
      if (receivingEvidenceInvocation(source, commandArgs, options.recordEvidence))
        return recordEvidenceCommand(argv, output(options), childOptions)
      return handler(argv, output(options), workflowPresentation, childOptions)
    })
  }
}

/** The child's argv: the tokens the separator kept for it stay its own. */
function workflowChildArgv(verb: string, source: string[], commandArgs: string[]): string[] {
  const separator = source.indexOf('--')
  return [
    'workflow',
    verb,
    ...(separator < 0 ? commandArgs : ['--', ...source.slice(separator + 1)]),
  ]
}

/**
 * The parsed `--record-evidence` option, and not the child's own arguments, declares the
 * receiving form of the exec hand-off, which takes no child command. A positional token
 * before the flag is the separator-less child shape (`workflow exec <child> --record-evidence`):
 * the ordinary exec path still owns that one and refuses it for want of `--`.
 */
function receivingEvidenceInvocation(
  source: string[],
  commandArgs: string[],
  recordEvidence: boolean | undefined,
): boolean {
  if (recordEvidence !== true) return false
  const flag = source.indexOf(RECORD_EVIDENCE_FLAG)
  if (flag < 2) return false
  const firstPositional = commandArgs.length ? source.indexOf(commandArgs[0]!, 2) : -1
  return firstPositional < 0 || firstPositional > flag
}

function registerWorkflowTreeCommands({
  workflow,
  workflowPresentation,
  handlerOptions,
  output,
}: WorkflowRegistration): void {
  workflow
    .command('hydrate')
    .description('write the production workflow tree into a project worktree')
    .option('--cwd <value>', 'select the project worktree to hydrate')
    .addOption(collectedOption('--discard <path>', 'overwrite or delete an unimported tree path'))
    .addOption(collectedOption('--path <path>', 'limit hydration to a tree path'))
    .option('--check', 'report drift without writing files')
    .allowExcessArguments(false)
    .action((options) =>
      hydrateCommand(workflowArgv('hydrate', [], options), workflowPresentation, {
        ...handlerOptions,
        cwd: options.cwd ?? handlerOptions.cwd,
      }),
    )

  jsonOption(
    authorOption(
      reasonOption(
        workflow
          .command('import')
          .description('import a project workflow tree as draft definitions')
          .option('--cwd <value>', 'select the project worktree to import')
          .option('--since <commit>', 'measure changed workflow paths from this commit'),
      ),
    ),
  )
    .allowExcessArguments(false)
    .action((options) =>
      importCommand(workflowArgv('import', [], options), output(options), {
        ...handlerOptions,
        cwd: options.cwd ?? handlerOptions.cwd,
      }),
    )

  promotionOptions(
    reasonOption(
      workflow
        .command('promote-tree')
        .description('promote newest workflow drafts that match a project workflow tree')
        .option('--cwd <value>', 'select the project workflow tree'),
    ),
  )
    .allowExcessArguments(false)
    .action((options) =>
      promoteTreeCommand(workflowArgv('promote-tree', [], options), workflowPresentation, {
        ...withPromotionOperator(handlerOptions, options),
        cwd: options.cwd ?? handlerOptions.cwd,
      }),
    )
}

function registerWorkflowCatalogue({
  workflow,
  output,
  handlerOptions,
}: WorkflowRegistration): void {
  const catalogue = workflow
    .command('catalogue')
    .description('inspect and change the workflow step catalogue')
    .action(() => {
      throw new Error(
        `unknown: ${PLATFORM_SLUG} workflow catalogue. Try show | set | promote | retire | fork | versions`,
      )
    })
  catalogue
    .command('*', { hidden: true })
    .description('refuse an unknown workflow catalogue command')
    .action(() => {
      throw new Error(
        `unknown: ${PLATFORM_SLUG} workflow catalogue. Try show | set | promote | retire | fork | versions`,
      )
    })
  jsonOption(
    catalogue
      .command('show')
      .description('show the workflow step catalogue')
      .option('--version <value>', 'show this catalogue version'),
  )
    .allowExcessArguments(false)
    .action((options) =>
      showCatalogueCommand(
        productArgv('catalogue', ['show'], options),
        output(options),
        handlerOptions,
      ),
    )
  jsonOption(
    authorOption(
      reasonOption(
        catalogue
          .command('set')
          .description('create a draft step catalogue from a JSON file')
          .option('--file <value>', 'read the catalogue definition from this file'),
      ),
    ),
  )
    .allowExcessArguments(false)
    .action((options) =>
      setCatalogueCommand(productArgv('catalogue', ['set'], options), output(options)),
    )
  for (const [verb, description] of [
    ['promote', 'promote a draft step catalogue version to production'],
    ['retire', 'retire a step catalogue version'],
  ] as const) {
    const command = reasonOption(catalogue.command(`${verb} <version>`).description(description))
    jsonOption(verb === 'promote' ? promotionOptions(command) : authorOption(command))
      .allowExcessArguments(false)
      .action((version, options) => {
        const argv = productArgv('catalogue', [verb, version], options)
        return verb === 'promote'
          ? promoteCatalogueCommand(
              argv,
              output(options),
              withPromotionOperator(handlerOptions, options),
            )
          : retireCatalogueCommand(argv, output(options))
      })
  }
  jsonOption(
    authorOption(
      reasonOption(
        catalogue
          .command('fork')
          .description('fork the step catalogue into a new draft version')
          .option('--from <value>', 'fork from this catalogue version'),
      ),
    ),
  )
    .allowExcessArguments(false)
    .action((options) =>
      forkCatalogueCommand(
        productArgv('catalogue', ['fork'], options),
        output(options),
        handlerOptions,
      ),
    )
  jsonOption(catalogue.command('versions').description('list step catalogue versions'))
    .allowExcessArguments(false)
    .action((options) => catalogueVersionsCommand(output(options), handlerOptions))
}

export function registerWorkflowCommands(
  program: Command,
  workflowPresentation: WorkflowPresentation = presentation,
  handlerOptions: WorkflowCommandOptions = {},
): void {
  const registration = workflowRegistration(program, workflowPresentation, handlerOptions)
  registerWorkflowDefinitions(registration)
  registerWorkflowVersions(registration)
  registerWorkflowRendering(registration)
  registerFlowTask(registration)
  registerWorkflowAdvancement(registration)
  registerWorkflowStepActionCommands(registration.workflow)
  registerWorkflowRulings(registration)
  registerWorkflowRepin(registration)
  registerWorkflowCursorAdmin(registration)
  registerWorkflowChildCommands(registration)
  registerWorkflowTreeCommands(registration)
  registerWorkflowCatalogue(registration)
  addCommandSpaceHelp(registration.workflow, 'workflow')
}
