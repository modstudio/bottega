// concern: cli
/** Registers extracted logic-verb adapters. Must not own application decisions. */

import { type Command, Option, type OptionValues } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { repeatable } from '../../../shared/cli-repeat-guard.ts'
import { formatReference } from '../../../shared/reference.ts'
import { bottegaEntryArgv } from '../../../shared/self-spawn.ts'
import type { agentCommand, agentsCommand } from '../agent/agent-commands.ts'
import { parseContinueArgs, refusedOwnerOptions } from '../cli/args.ts'
import { db, sessionId } from '../database/db.ts'
import { keyedCursorOption } from '../dispatch/keyed-run-cursor-admission.ts'
import { formatPassingGate, passingGateForArgument } from '../gate/gate-passed.ts'
import { architectGateProcessExitCode, runArchitectGate } from '../gate/gate-run.ts'
import { jobTakesFidelity } from '../jobs/job-fidelity.ts'
import { JOBS } from '../jobs/jobs.ts'
import { formatOutcomeLine } from '../outcome-line.ts'
import {
  REVIEW_COVERAGE,
  REVIEW_LIMITS,
  REVIEW_OVERLAP,
  REVIEW_REPRODUCED,
} from '../review/review-vocabulary.ts'
import { resolveRunIdentifier } from '../run/run-identifier.ts'
import { SHIP_CLEANUP_RESIDUE_EXIT_CODE } from '../ship-cleanup/ship-cleanup-decision.ts'
import { registerDatabaseCommands } from './database.ts'
import { ORCH_DO_OPTIONS } from './do-options.ts'
import { efficiencyCommand, provisioningAliasOptions } from './efficiency-command.ts'
import { registerHostLoadCommands } from './host-load.ts'
import { registerLaunchAgentRefreshCommand } from './launch-agent-refresh.ts'
import { registerLensCommands } from './lens.ts'
import { registerMachineJournalCommand } from './machine-journal.ts'
import { registerMachineStorePathCommand } from './machine-store-path.ts'
import { registerMcpRelayCommand } from './mcp-relay-command.ts'
import { addRemovedFlags, refuseRemovedFlags } from './removed-flags.ts'
import {
  answerCommandDefinition,
  continueCommandDefinition,
  retryCommandDefinition,
} from './run-message-options.ts'
import {
  collect,
  describedCommand,
  HEARTBEAT_UNARMED_ENTRY,
  log,
  productArgv,
  rawArgv,
  unboundEntryHelp,
  values,
  write,
  writeStdout,
} from './support.ts'
import { registerWorkflowCommands } from './workflow.ts'

const collectedOption = (flags: string, description: string) =>
  repeatable(new Option(flags, description).argParser(collect).default([]))

const checkCommand = async (
  ...args: Parameters<typeof import('../check/check-commands.ts').checkCommand>
) => (await import('../check/check-commands.ts')).checkCommand(...args)
const closeOutCommand = async (
  ...args: Parameters<typeof import('./change-tree-close-out.ts').changeTreeCloseOutCommand>
) => (await import('./change-tree-close-out.ts')).changeTreeCloseOutCommand(...args)
const contractCommand = async (
  ...args: Parameters<typeof import('../contract/contract-command.ts').contractCommand>
) => (await import('../contract/contract-command.ts')).contractCommand(...args)
const enforcementCommand = async (
  ...args: Parameters<typeof import('../enforcement/enforcement-commands.ts').enforcementCommand>
) => (await import('../enforcement/enforcement-commands.ts')).enforcementCommand(...args)
const pendingCommand = async (
  ...args: Parameters<typeof import('../evidence/pending-commands.ts').pendingCommand>
) => (await import('../evidence/pending-commands.ts')).pendingCommand(...args)
const tellCommand = async (
  ...args: Parameters<typeof import('../mailbox/mailbox-commands.ts').tellCommand>
) => (await import('../mailbox/mailbox-commands.ts')).tellCommand(...args)
const relayCommand = async (
  ...args: Parameters<typeof import('../operator/operator-commands.ts').relayCommand>
) => (await import('../operator/operator-commands.ts')).relayCommand(...args)
const waitingCommand = async (
  ...args: Parameters<typeof import('../operator/operator-commands.ts').waitingCommand>
) => (await import('../operator/operator-commands.ts')).waitingCommand(...args)
const resultCommand = async (
  ...args: Parameters<typeof import('../collect/collection-commands.ts').resultCommand>
) => (await import('../collect/collection-commands.ts')).resultCommand(...args)
const waitCommand = async (
  ...args: Parameters<typeof import('../collect/collection-commands.ts').waitCommand>
) => (await import('../collect/collection-commands.ts')).waitCommand(...args)
const peekCommand = async (
  ...args: Parameters<typeof import('../collect/collection-commands.ts').peekCommand>
) => (await import('../collect/collection-commands.ts')).peekCommand(...args)
const renameMachine = async (
  ...args: Parameters<typeof import('../record/machine-name-command.ts').renameMachine>
) => (await import('../record/machine-name-command.ts')).renameMachine(...args)
const retireMachine = async (
  ...args: Parameters<typeof import('../record/machine-name-command.ts').retireMachine>
) => (await import('../record/machine-name-command.ts')).retireMachine(...args)
const storageCommand = async (
  ...args: Parameters<typeof import('../monitor/storage-commands.ts').storageCommand>
) => (await import('../monitor/storage-commands.ts')).storageCommand(...args)
const reclaimCommand = async (
  ...args: Parameters<typeof import('../reclaim/reclaim-commands.ts').reclaimCommand>
) => (await import('../reclaim/reclaim-commands.ts')).reclaimCommand(...args)
const treeCreateCommand = async (
  ...args: Parameters<typeof import('../hook-tree/tree-commands.ts').treeCreateCommand>
) => (await import('../hook-tree/tree-commands.ts')).treeCreateCommand(...args)
const treeOpenCommand = async (
  ...args: Parameters<typeof import('../hook-tree/tree-commands.ts').treeOpenCommand>
) => (await import('../hook-tree/tree-commands.ts')).treeOpenCommand(...args)
const treeRemoveCommand = async (
  ...args: Parameters<typeof import('../hook-tree/tree-commands.ts').treeRemoveCommand>
) => (await import('../hook-tree/tree-commands.ts')).treeRemoveCommand(...args)
const treeRefreshCommand = async (
  ...args: Parameters<typeof import('../recipe/tree-refresh.ts').treeRefreshCommand>
) => (await import('../recipe/tree-refresh.ts')).treeRefreshCommand(...args)
const treeReseedCommand = async (
  ...args: Parameters<typeof import('../recipe/tree-reseed.ts').treeReseedCommand>
) => (await import('../recipe/tree-reseed.ts')).treeReseedCommand(...args)
const metricCommand = async (
  ...args: Parameters<typeof import('../metric/metric-commands.ts').metricCommand>
) => (await import('../metric/metric-commands.ts')).metricCommand(...args)
const typedQuestionCommand = async (
  ...args: Parameters<
    typeof import('../typed-question/typed-question-commands.ts').typedQuestionCommand
  >
) => (await import('../typed-question/typed-question-commands.ts')).typedQuestionCommand(...args)
const typedQuestionBacktestCommand = async (
  ...args: Parameters<
    typeof import('../typed-question/typed-question-commands.ts').typedQuestionBacktestCommand
  >
) =>
  (await import('../typed-question/typed-question-commands.ts')).typedQuestionBacktestCommand(
    ...args,
  )
const epicCommand = async (
  ...args: Parameters<typeof import('../epic/epic-commands.ts').epicCommand>
) => (await import('../epic/epic-commands.ts')).epicCommand(...args)
const loadSubscriptionCostContext = async (
  ...args: Parameters<
    typeof import('../run/run-subscription-prices.ts').loadSubscriptionCostContext
  >
) => (await import('../run/run-subscription-prices.ts')).loadSubscriptionCostContext(...args)
const finishHarnessRun = async (
  ...args: Parameters<typeof import('../run/run-harness-finish.ts').finishHarnessRun>
) => (await import('../run/run-harness-finish.ts')).finishHarnessRun(...args)
const doCommand = async (
  ...args: Parameters<typeof import('../dispatch/dispatch-cli-service.ts').doCommand>
) => (await import('../dispatch/dispatch-cli-service.ts')).doCommand(...args)
const pickPreviewCommand = async (
  ...args: Parameters<typeof import('../dispatch/dispatch-cli-service.ts').pickPreviewCommand>
) => (await import('../dispatch/dispatch-cli-service.ts')).pickPreviewCommand(...args)
const spawnsCommand = async (
  ...args: Parameters<typeof import('../health/spawn-commands.ts').spawnsCommand>
) => (await import('../health/spawn-commands.ts')).spawnsCommand(...args)
const jobsCommand = async (
  ...args: Parameters<typeof import('../jobs/job-commands.ts').jobsCommand>
) => (await import('../jobs/job-commands.ts')).jobsCommand(...args)
const answerClosedWorkflowQuestionCommand = async (
  ...args: Parameters<
    typeof import('../run/run-message-commands.ts').answerClosedWorkflowQuestionCommand
  >
) => (await import('../run/run-message-commands.ts')).answerClosedWorkflowQuestionCommand(...args)
const answerCommand = async (
  ...args: Parameters<typeof import('../run/run-message-commands.ts').answerCommand>
) => (await import('../run/run-message-commands.ts')).answerCommand(...args)
const continueCommand = async (
  ...args: Parameters<typeof import('../run/run-message-commands.ts').continueCommand>
) => (await import('../run/run-message-commands.ts')).continueCommand(...args)
const retryCommand = async (
  ...args: Parameters<typeof import('../run/run-message-commands.ts').retryCommand>
) => (await import('../run/run-message-commands.ts')).retryCommand(...args)

const localRunId = (input: string | number) => resolveRunIdentifier(db(), input)
const CONTINUE_USAGE = `${PLATFORM_SLUG} run continue <id> [--findings] [--follow] [--cursor <number>] [--file PATH | "<what next>"]`
const keyedTurnOptions = (options: { cursor?: string }) => ({
  cursor: keyedCursorOption(options.cursor),
})
const displayRunNumber = (recordId: string): number =>
  (db().query('SELECT number FROM run WHERE record_id=?').get(recordId) as { number: number })
    .number
const presentation = {
  log,
  error: (...values: unknown[]) => console.error(...values),
  setExitCode: (code: number) => {
    process.exitCode = code
  },
  exit: (code: number): never => process.exit(code),
  now: Date.now,
  printRunId: (id: string) => write(`${formatReference('run', displayRunNumber(id))}\n`),
}
const scoreSuffix = (jobName: string) =>
  (jobTakesFidelity(jobName) ? ' [drifted|partial|faithful]' : '') +
  (JOBS[jobName]?.findings
    ? ` [--reproduced ${REVIEW_REPRODUCED.join('|')}] [--coverage ${REVIEW_COVERAGE.join('|')}] [--limits ${REVIEW_LIMITS.join('|')}] [--overlap ${REVIEW_OVERLAP.join('|')}]`
    : '')
const pairHint = (partner: { id: string; agent: string; reason?: string }) => {
  const number = displayRunNumber(partner.id)
  return `pair: run ${number} (${partner.agent}) is comparable (${partner.reason ?? 'same task'}) — record with --better-than ${number} | --worse-than ${number} | --same-as ${number}`
}
const runFlags = (options: OptionValues) => ({
  detach: Boolean(options.detach),
  follow: Boolean(options.follow),
  quiet: Boolean(options.quiet),
})
const runGateCommand = async (): Promise<void> => {
  const result = await runArchitectGate({ write: (chunk) => write(chunk) })
  log(
    formatOutcomeLine(
      'commitUnknown' in result
        ? {
            kind: 'gate',
            id: result.number,
            checkedTree: null,
            ...result,
          }
        : { kind: 'gate', id: result.number, ...result },
    ),
  )
  presentation.setExitCode(architectGateProcessExitCode(result.exitCode))
}
const reparsedArgs = (positionals: unknown[], options: OptionValues): string[] => [
  ...productArgv('reparse', [], options).slice(1),
  ...values(positionals),
]
const tellByIdentifier = (
  id: string,
  message: unknown[],
  command: Command,
  options: OptionValues,
) =>
  tellCommand(
    localRunId(id),
    reparsedArgs(message, options),
    Boolean(options.ping),
    presentation,
    refusedOwnerOptions(command, 'run tell', 'run'),
  )
const answerByIdentifier = async (
  id: string,
  message: unknown[],
  command: Command,
  options: OptionValues,
) => {
  const { resolveAnswerTarget } = await import('../run/run-answer-identifier.ts')
  const argv = reparsedArgs(message, options)
  const target = await resolveAnswerTarget(db(), id, sessionId())
  if (target.kind === 'workflow-question') {
    await answerClosedWorkflowQuestionCommand(
      target,
      argv,
      Boolean(options.recordOnly),
      Boolean(options.json),
      runFlags(options),
      presentation,
      refusedOwnerOptions(command, 'question answer', 'question'),
    )
    return
  }
  await answerCommand(
    target.runRecordId,
    argv,
    Boolean(options.recordOnly),
    Boolean(options.json),
    runFlags(options),
    presentation,
    refusedOwnerOptions(command, 'question answer', 'question'),
    { output: { log, error: console.error } },
  )
}
const relayByIdentifier = async (id: string, command: Command, options: OptionValues) => {
  const { resolveQuestionIdentifier } = await import('../run/question-identifier.ts')
  return relayCommand(
    localRunId(id),
    reparsedArgs(command.args.slice(1), options),
    options.note,
    presentation,
    (question) => resolveQuestionIdentifier(db(), question),
  )
}
const resultByIdentifier = (id: string, options: OptionValues) =>
  resultCommand(
    db(),
    productArgv('result', [String(localRunId(id))], options),
    scoreSuffix,
    presentation,
  )
const waitByIdentifiers = (ids: string[], options: OptionValues) =>
  waitCommand(
    db(),
    productArgv(
      'wait',
      ids.map((id) => String(localRunId(id))),
      options,
    ),
  )

type LogicDependencies = {
  continuationFindingsForRun?: typeof import('../review/review-continuation-findings.ts').continuationFindingsForRun
  continueCommandDependencies?: NonNullable<Parameters<typeof continueCommand>[6]>
  agentCommand?: typeof agentCommand
  agentsCommand?: typeof agentsCommand
}

const TREE_DESCRIPTIONS = {
  create: 'create a project worktree and print its path',
  open: 'open an architect-owned worktree on a finished run branch',
  remove: 'release an architect-owned worktree',
  refresh: 'fast-forward a clean worktree and refresh its provisions',
  reseed: 'replace a worktree seed and its provisions',
} as const

function registerMcpServers(program: Command): void {
  program
    .command('mcp-headers [server]', { hidden: true })
    .description('print declared server headers as JSON')
    .allowExcessArguments(false)
    .addHelpText(
      'after',
      `\nUsed by harness header helpers. Missing config is refused with the \`${PLATFORM_SLUG} config set <path>\` remedy. Example: ${PLATFORM_SLUG} mcp headers stopal`,
    )
    .action(async (server: string | undefined) =>
      (await import('../mcp/mcp-commands.ts')).mcpHeadersCommand(server, presentation),
    )
  program
    .command('mcp-connect <server>', { hidden: true })
    .description('serve a declared MCP server over stdio')
    .option('--policy <policy>', 'filter tools with the reader or writer policy')
    .option('--project <project>', 'project whose tool policy is applied')
    .option('--tree <path>', 'run tree used by a policy-filtered launch')
    .allowExcessArguments(false)
    .addHelpText(
      'after',
      `\nWithout --policy, tools and resources are relayed unchanged. Refusals and remedies:\n` +
        `- --policy must be reader or writer.\n` +
        `- --project is required with --policy; --tree is optional outside a worker and required inside one.\n` +
        `- A policy launch refuses a project-relative stdio command; declare a bare command or absolute path.\n` +
        `- A rejected credential says "authorization from config <path> was rejected; run ${PLATFORM_SLUG} config set <path>".\n` +
        `- Missing config names its path and ${PLATFORM_SLUG} config set <path>.\n` +
        `- A worker may connect only to servers granted to its recorded run; retry from that run or update the project's MCP selection.\n` +
        `- In a worker, pass --tree <this run's recorded worktree>; outside a worker, any supplied --tree must be a recorded worktree of --project. Start or retry the matching run.\n` +
        `Example: ${PLATFORM_SLUG} mcp connect stopal`,
    )
    .action(async (server: string, options: { policy?: string; project?: string; tree?: string }) =>
      (await import('../mcp/mcp-connect.ts')).mcpConnectCommand(server, options),
    )
  registerMcpRelayCommand(program)
  program
    .command('ask-server')
    .description('serve the worker question channel')
    .allowExcessArguments(false)
    .action(async () => {
      try {
        await (await import('../ask/ask.ts')).serveAsk()
      } catch (error) {
        ;(await import('../ask/ask-failure.ts')).writeAskServerFailure(error)
        throw error
      }
    })
  program
    .command('mcp-serve-child [harness-pid] [harness-start-time]', { hidden: true })
    .allowExcessArguments(false)
    .action(async (harnessPid: string | undefined, harnessStartTime: string | undefined) => {
      if (Boolean(harnessPid) !== Boolean(harnessStartTime))
        throw new Error('the MCP serve child requires both harness pid and start time')
      const pid = harnessPid ? Number(harnessPid) : null
      if (pid !== null && (!Number.isSafeInteger(pid) || pid <= 1))
        throw new Error('the MCP serve child harness pid must be an integer greater than one')
      await (await import('../mcp/mcp.ts')).serveDocsMcp(
        pid !== null && harnessStartTime ? { pid, startTime: harnessStartTime } : null,
      )
    })
}

function epicRegisteredProjectWorkingDirectoryRefusal(): string {
  return `${PLATFORM_SLUG} workflow epic requires a registered project working directory`
}

function registerCloseOut(program: Command): void {
  describedCommand(program, 'close-out <id>', 'release a terminal run worktree and its claims')
    .option('--non-blocking', 'refuse instead of waiting for the cleanup lock')
    .option('--json', 'write the close-out result as JSON')
    .allowExcessArguments(false)
    .action((id, options) =>
      closeOutCommand(
        localRunId(id),
        Boolean(options.nonBlocking),
        presentation,
        Boolean(options.json),
      ),
    )
}

function registerEfficiencyCommands(program: Command): void {
  program
    .command('efficiency')
    .description('report orchestration efficiency; median is nearest-rank 50th percentile')
    .option('--since <duration>', 'limit the current window by age (default: 7d)')
    .addOption(collectedOption('--section <name>', 'print one section; repeat to select more'))
    .option('--project <name>', 'limit project-keyed evidence to one project')
    .option('--json', 'write the report as JSON')
    .allowExcessArguments(false)
    .action((options) =>
      efficiencyCommand(
        {
          since: options.since,
          sections: options.section,
          project: options.project,
          json: Boolean(options.json),
        },
        { write: writeStdout },
      ),
    )
  program
    .command('provisioning')
    .description('alias the provisioning or run-resources efficiency section')
    .option('--project <name>', 'limit samples to one project')
    .option('--since <duration>', 'limit samples by age')
    .option('--resources', 'report run CPU time and peak memory instead')
    .option('--json', 'write the report as JSON')
    .allowExcessArguments(false)
    .action((options) =>
      efficiencyCommand(
        provisioningAliasOptions({
          project: options.project,
          since: options.since,
          json: Boolean(options.json),
          resources: Boolean(options.resources),
        }),
        { write: writeStdout },
      ),
    )
}

function registerMachineInspectionCommands(program: Command): void {
  registerEfficiencyCommands(program)
  registerHostLoadCommands(program)
  registerMachineJournalCommand(program, { write })
  registerMachineStorePathCommand(program, { write })
  registerLaunchAgentRefreshCommand(program, { log })
}

function registerMachineSleepCommand(program: Command): void {
  program
    .command('sleep')
    .description('report whether this machine is idle enough to sleep')
    .option('--dry-run', 'print the verdict without taking provider action')
    .option('--if-idle', 'sleep the opted-in machine when every idle fact permits it')
    .allowExcessArguments(false)
    .action(async (options) => {
      if (Boolean(options.dryRun) === Boolean(options.ifIdle)) {
        throw new Error('machine sleep requires exactly one of --dry-run or --if-idle')
      }
      const { formatMachineSleepReport, machineSleepEvaluation } = await import(
        '../machine-sleep/machine-sleep-command.ts'
      )
      if (options.dryRun) {
        const evaluation = await machineSleepEvaluation()
        log(formatMachineSleepReport(evaluation.facts, evaluation.verdict))
        return
      }
      const { machineSleepIfIdle } = await import('../machine-sleep/machine-sleep-run.ts')
      const { evaluation, execution } = await machineSleepIfIdle()
      log(formatMachineSleepReport(evaluation.facts, evaluation.verdict))
      if (!execution) return
      if (execution.status === 'kept')
        throw new Error(`machine sleep kept the server up: ${execution.error}`)
      log(
        `deleted: snapshot ${execution.snapshotId} is available and the server delete was accepted`,
      )
    })
}

function registerMachineWakeCommand(program: Command): void {
  program
    .command('wake <short-name>')
    .description('bring a sleeping machine back and wait for SSH')
    .option('--quiet', 'print nothing on success and one stderr line on refusal')
    .allowExcessArguments(false)
    .action(async (shortName, options) => {
      const { machineWakeCommand } = await import('../machine-sleep/machine-wake-command.ts')
      await machineWakeCommand(String(shortName), Boolean(options.quiet), {
        wake: (await import('../machine-sleep/machine-wake-run.ts')).machineWake,
        log,
        error: presentation.error,
        setExitCode: presentation.setExitCode,
      })
    })
}

function registerMachineAttentionCommands(program: Command): void {
  registerMachineInspectionCommands(program)
  registerMachineSleepCommand(program)
  registerMachineWakeCommand(program)
  program
    .command('rename')
    .description('change this machine name')
    .option('--short-name <name>', 'short machine name')
    .option('--display-name <name>', 'display machine name')
    .allowExcessArguments(false)
    .action((options) =>
      renameMachine({ shortName: options.shortName, displayName: options.displayName }),
    )
  program
    .command('retire <short-name>')
    .description('retire a machine and permanently reserve its names')
    .option('--yes', 'retire without interactive confirmation')
    .allowExcessArguments(false)
    .action(async (shortName, options) => {
      if (!options.yes) {
        if (!process.stdin.isTTY)
          throw new Error('machine retire requires an interactive terminal or --yes')
        const { createInterface } = await import('node:readline/promises')
        const terminal = createInterface({ input: process.stdin, output: process.stderr })
        const answer = await terminal.question(
          `Retire machine ${shortName}? Type the short name to confirm: `,
        )
        terminal.close()
        if (answer !== shortName) throw new Error('machine retirement was not confirmed')
      }
      log(`retired ${await retireMachine(String(shortName))}`)
    })
  program
    .command('setup-ask')
    .description('install the live worker question channel')
    .allowExcessArguments(false)
    .action(async () => {
      const code = await (await import('../ask/ask-commands.ts')).setupAskCommand(presentation)
      if (code) process.exitCode = code
    })
  program
    .command('monitor')
    .description('inspect machine conditions that need attention')
    .option('--limit <value>', 'maximum monitor history rows to list')
    .option('--ack-notices <value>', 'comma-separated notice identifiers to acknowledge')
    .option('--backstop', 'record the monitor pass as a scheduled backstop')
    .option('--history', 'list recorded monitor passes')
    .option('--lock-holder', 'show the process holding the orchestrator store write lock')
    .option('--notices', 'claim undelivered monitor notices for this session')
    .option(
      '--skip-board-refresh',
      'claim notices without refreshing the board or observing hosted pressure',
    )
    .option('--json', 'write the monitor result as JSON; --history emits {history, releases}')
    .allowExcessArguments(false)
    .action(async (options) =>
      (await import('../monitor/monitor-commands.ts')).monitorCommand(
        {
          ackNotices: options.ackNotices,
          notices: Boolean(options.notices),
          history: Boolean(options.history),
          lockHolder: Boolean(options.lockHolder),
          backstop: Boolean(options.backstop),
          limit: Number(options.limit ?? 20),
          json: Boolean(options.json),
          skipBoardRefresh: Boolean(options.skipBoardRefresh),
        },
        { ...presentation, write: writeStdout },
      ),
    )
  program
    .command('storage')
    .description('measure run, worktree, store, and volume storage')
    .option('--json', 'write the storage report as JSON')
    .allowExcessArguments(false)
    .action((options) => storageCommand(Boolean(options.json), { write: writeStdout }))
  program
    .command('reclaim <kind> [subject]')
    .description('reclaim one classified stale resource')
    .option('--dry-run', 'report the reclamation without applying it')
    .allowExcessArguments(false)
    .action(async (kind, subject, options) =>
      reclaimCommand(kind, subject, Boolean(options.dryRun), presentation),
    )
}

function registerTreeCommands(program: Command): void {
  const tree = program.command('tree').description('create, refresh, and release worktrees')
  tree
    .command('reclaim <change>')
    .description('archive and forcibly reclaim one owner-checked change tree')
    .allowExcessArguments(false)
    .addHelpText(
      'after',
      `\nUse this only when \`${PLATFORM_SLUG} change reconcile\` keeps a change tree for unique work you have decided to give up, or when a plain removal keeps failing. It archives an unlanded branch first, so its commits stay reachable from the archive ref, then removes the tree by force and finishes the teardown. It refuses a tree owned by another machine (run it on that machine) and a tree with a live claim (wait for the named holder to exit).\n\nExample:\n  ${PLATFORM_SLUG} tree reclaim DEV-2909`,
    )
    .action(async (change) => {
      await (await import('../lifecycle/reconciler-adapter.ts')).reclaimMachineChangeTree(change)
      log(`reclaimed change tree for ${change}`)
    })
  tree
    .command('create')
    .description(TREE_DESCRIPTIONS.create)
    .requiredOption('--name <text>', 'name the worktree')
    .option('--key <KEY>', 'attribute the worktree to this task and its default branch name')
    .option('--base <ref>', 'create the worktree from this revision')
    .option('--seed <value>', 'provision the worktree from this project seed')
    .option('--cwd <path>', 'select the project from this working directory', process.cwd())
    .allowExcessArguments(false)
    .action(async (options) =>
      treeCreateCommand(
        {
          cwd: options.cwd,
          name: options.name,
          key: options.key,
          base: options.base,
          seed: options.seed,
        },
        { writePath: (path) => write(`${path}\n`), error: presentation.error },
      ),
    )
  tree
    .command('open <run>')
    .description(TREE_DESCRIPTIONS.open)
    .option('--seed <value>', 'provision the worktree from this project seed')
    .allowExcessArguments(false)
    .action((run, options) =>
      treeOpenCommand(localRunId(run), options.seed, { log, error: presentation.error }),
    )
  tree
    .command('remove <path>')
    .description(TREE_DESCRIPTIONS.remove)
    .allowExcessArguments(false)
    .action((path) => treeRemoveCommand(path, { log }))
  tree
    .command('refresh <path>')
    .description(TREE_DESCRIPTIONS.refresh)
    .allowExcessArguments(false)
    .action((path) => treeRefreshCommand(path, { log }))
  tree
    .command('reseed [seed]')
    .description(TREE_DESCRIPTIONS.reseed)
    .option('--path <tree>', 'select the worktree to reseed', process.cwd())
    .allowExcessArguments(false)
    .action((seed, options) => treeReseedCommand(options.path, seed, { log }))
  tree
    .command('ship-cleanup <branch>')
    .description('remove ephemeral resources for a landed branch')
    .allowExcessArguments(false)
    .action(async (branch) => {
      const cleanup = await import('../ship-cleanup/ship-cleanup.ts')
      const report = await cleanup.shipCleanup(branch)
      log(cleanup.formatShipCleanup(report))
      if (!report.verdict.clean) process.exitCode = SHIP_CLEANUP_RESIDUE_EXIT_CODE
    })
}

function registerAgentCommands(program: Command, runAgentCommand?: typeof agentCommand): void {
  addRemovedFlags(
    describedCommand(program, 'agent [args...]', 'inspect and change agent registrations')
      .option('--space <slug>', 'record space for share or unshare')
      .option('--all', 'share every local agent')
      .option('--harness <value>', 'set the agent harness')
      .option('--backend <value>', 'set the model backend')
      .option('--model <value>', 'set the model identifier')
      .option('--base-url <value>', 'set the model endpoint URL')
      .option('--api-key-secret <path>', 'set the config path holding the endpoint API key')
      .option('--clear-api-key-secret', 'clear the endpoint API key reference')
      .option('--provider <slug>', 'set the credential provider')
      .option('--clear-provider', 'clear the credential provider')
      .option('--request-settings <json>', 'set OpenRouter request settings as a JSON object')
      .option('--clear-request-settings', 'clear OpenRouter request settings')
      .option('--context-tokens <value>', 'set the served context window')
      .option('--billing <value>', 'set the billing class')
      .option(
        '--route-metered <value>',
        "allow automatic read-only routing to this metered agent; spend limits live in the provider key's own settings",
      )
      .option(
        '--trains-on-inputs <value>',
        'declare whether the agent provider may train on submitted inputs',
      )
      .option('--jobs <value>', 'allow these comma-separated jobs or any')
      .option('--prefer <value>', 'prefer these comma-separated jobs')
      .option('--max-concurrent <value>', 'limit concurrent runs for this agent')
      .option('--enabled <value>', 'enable or disable the agent')
      .option('--reason <value>', 'record why the agent is disabled')
      .option('--fresh', 'probe again even when a passed probe result is cached'),
    'agent set',
  ).action(async (args, options) => {
    const argv = productArgv('agent', args, options)
    refuseRemovedFlags(options, 'agent set')
    return (runAgentCommand ?? (await import('../agent/agent-commands.ts')).agentCommand)(
      argv,
      presentation,
    )
  })
}

function registerMetricCommands(program: Command): void {
  describedCommand(program, 'metric [action]', 'collect or report orchestration efficiency metrics')
    .option('--days <value>', 'collect this many days of metric inputs')
    .option('--window <value>', 'report metrics over this many days')
    .allowExcessArguments(false)
    .action((action, options) =>
      metricCommand(
        {
          collect: action === 'collect',
          days: Number(options.days ?? 30),
          window: Number(options.window ?? 14),
        },
        presentation,
      ),
    )
  const typedQuestion = describedCommand(
    program,
    'typed-question',
    'report typed-question outcomes and operating cost',
  )
    .option('--question <id>', 'report or backtest one question id')
    .option('--days <value>', 'limit answers to this many days')
    .option('--job <name>', 'select a spec subject job')
    .option('--json', 'write the report as JSON')
    .allowExcessArguments(false)
    .action((options) =>
      typedQuestionCommand(
        {
          question: options.question,
          days: options.days,
          job: options.job,
          json: Boolean(options.json),
        },
        presentation,
      ),
    )
  typedQuestion
    .command('backtest')
    .description('ask a declared typed question about unanswered historical subjects')
    .requiredOption('--question <id>', 'select a declared question id')
    .requiredOption('--version <value>', 'select a declared question version')
    .option('--job <name>', 'select a spec subject job')
    .option('--limit <value>', 'limit backtest subjects')
    .option('--project <name>', 'select a registered project')
    .allowExcessArguments(false)
    .action((options) => typedQuestionBacktestCommand(options, presentation))
}

async function epicAction(
  key: string,
  json: boolean,
  presentation: { log(value: string): void },
): Promise<void> {
  const project = (await import('../project/projects.ts')).projectAt(process.cwd())
  if (!project) throw new Error(epicRegisteredProjectWorkingDirectoryRefusal())
  await epicCommand(project.name, key, json, presentation, {
    subscriptionCost: await loadSubscriptionCostContext(),
  })
}

function registerRunResults(program: Command): void {
  describedCommand(program, 'result <id>', 'collect a finished run result')
    .option('--quiet', 'suppress status guidance')
    .option('--artifacts', 'print the run artifact manifest')
    .allowExcessArguments(false)
    .action((id, options) => resultByIdentifier(id, options))
  describedCommand(program, 'finish <id>', 'record the reply from a harness-executed run')
    .allowExcessArguments(false)
    .action(async (id) => {
      const result = await finishHarnessRun(localRunId(id), {
        renewTaskClaim: (await import('../workflow/workflow-task-claim.ts')).renewTaskClaim,
      })
      presentation.printRunId(result.record_id)
    })
}

function registerDoCommand(program: Command): void {
  const doVerb = describedCommand(
    program,
    'do <job> [prompt...]',
    `dispatch a job to a routed agent${unboundEntryHelp('start')}

Refuses before reserving a run when the calling session has neither an armed heartbeat nor a heartbeat start recorded in the last 15 minutes. Arm the command supplied at session start, then retry. The refusal is passed only by the user's override entry: ${HEARTBEAT_UNARMED_ENTRY}.`,
  )
  for (const option of ORCH_DO_OPTIONS) {
    if ('name' in option && option.name === 'deliverable')
      doVerb.addOption(collectedOption(option.flags, option.description))
    else doVerb.option(option.flags, option.description)
  }
  addRemovedFlags(doVerb, 'run start')
  doVerb.action(async (_job, _prompt, options, command) => {
    const argv = rawArgv(command)
    refuseRemovedFlags(options, 'run start')
    await doCommand(argv, {
      error: console.error,
      printRunId: (id) => write(`${formatReference('run', id)}\n`),
      cwd: process.cwd,
    })
  })
}

function registerWaitingCommand(program: Command): void {
  describedCommand(program, 'waiting', 'list questions waiting for a ruling')
    .option('--json', 'write the waiting questions as JSON')
    .option('--claim-notifications', 'claim and include pending ruling notifications')
    .allowExcessArguments(false)
    .action(
      async (options) =>
        await waitingCommand(
          { json: Boolean(options.json), claimNotifications: Boolean(options.claimNotifications) },
          presentation,
        ),
    )
}

function registerAgentCatalogueCommands(
  program: Command,
  runAgentCommand: typeof agentCommand | undefined,
  runAgentsCommand: typeof agentsCommand | undefined,
): void {
  registerAgentCommands(program, runAgentCommand)
  describedCommand(program, 'agents', "list local agents or one space's shared declarations")
    .option('--json', 'write agent capabilities as JSON')
    .option('--space <slug>', 'list shared declarations in this record space')
    .allowExcessArguments(false)
    .action(async (options) =>
      (runAgentsCommand ?? (await import('../agent/agent-commands.ts')).agentsCommand)(
        Boolean(options.json),
        presentation,
        options.space,
      ),
    )
}

// biome-ignore lint/complexity/noExcessiveLinesPerFunction: The declaration order is the public help tree and stays explicit here.
export function register(program: Command, dependencies: LogicDependencies = {}): void {
  registerDatabaseCommands(program, presentation)
  program
    .command('enforcement')
    .description('show the mechanical checks resolved for registered projects')
    .option('--project <name>', 'registered project to inspect')
    .option('--all', 'inspect every registered project')
    .option('--json', 'write the enforcement report as JSON')
    .allowExcessArguments(false)
    .action((options) =>
      enforcementCommand(options, {
        log,
        error: (...values) => console.error(...values),
        setExitCode: (code) => {
          process.exitCode = code
        },
        cwd: process.cwd,
      }),
    )
  program
    .command('check [kind]')
    .description('run a project spelling, attribution, or comment check')
    .option('--enabled', 'run every check enabled for the project')
    .option('--project <value>', 'registered project to check')
    .option('--fix', 'write spelling corrections')
    .option('--message <file>', 'file containing the commit message to check')
    .option('--range [rev-range]', 'Git revision range whose commits are checked')
    .option('--pr <number-or-url>', 'pull request number or URL to check')
    .option('--report', 'report comment findings without refusing them')
    .allowExcessArguments(false)
    .action((kind, options) =>
      checkCommand(productArgv('check', kind ? [kind] : [], options), {
        log,
        setExitCode: (code) => {
          process.exitCode = code
        },
        stdinText: () => Bun.stdin.text(),
        stdinIsTTY: () => process.stdin.isTTY,
        cwd: process.cwd,
      }),
    )
  registerTreeCommands(program)
  describedCommand(program, 'contract <job>', 'print the worker reply contract for a job')
    .allowExcessArguments(false)
    .action((job) => contractCommand(job, { write }))
  program
    .command('mcp [verb]')
    .description('serve an orchestrator model-context-protocol endpoint')
    .option('--config', 'print the server configuration instead of serving')
    .option('--project <value>', 'project exposed by the server')
    .allowExcessArguments(false)
    .action(async (verb, options) =>
      (await import('../mcp/mcp-commands.ts')).mcpCommand(
        Boolean(options.config),
        verb,
        options.project,
        bottegaEntryArgv(PLATFORM_SLUG)[0]!,
        presentation,
      ),
    )
  registerWorkflowCommands(program)
  registerLensCommands(program)
  program
    .command('fix-defect [key]')
    .option('--waiting', 'list filed defect issues waiting in the queue')
    .option('--cwd <path>', 'resolve the waiting queue from this project checkout')
    .option('--json', 'write the waiting queue as JSON')
    .allowExcessArguments(false)
    .action(async (key, options) =>
      (await import('../record/record-commands.ts')).fixDefectCommand(
        key,
        { waiting: Boolean(options.waiting), json: Boolean(options.json), cwd: options.cwd },
        presentation,
      ),
    )
  describedCommand(program, 'state', 'print the orchestrator state as JSON')
    .option('--days <value>', 'limit history to this many days')
    .allowExcessArguments(false)
    .action(async (options) =>
      (await import('../record/record-commands.ts')).stateCommand(
        options.days ? Number(options.days) : null,
        presentation,
      ),
    )
  describedCommand(program, 'search <query>', 'search saved run prompts, replies, and notes')
    .option('--limit <value>', 'limit the number of matches')
    .option('--full', 'print complete matching content')
    .option('--json', 'write the search results as JSON')
    .allowExcessArguments(false)
    .action(async (query, options) =>
      (await import('../record/record-commands.ts')).searchCommand(
        query,
        {
          limit: Number(options.limit ?? 20),
          full: Boolean(options.full),
          json: Boolean(options.json),
        },
        presentation,
      ),
    )
  describedCommand(program, 'tell <id> [message...]', 'queue a message for a running worker')
    .allowUnknownOption(true)
    .option('--file <value>', 'read the message from this file')
    .option('--ping', 'print the run state after queuing the message')
    .action((id, message, options, command) => tellByIdentifier(id, message, command, options))
  describedCommand(program, 'relay <id>', 'relay a worker question to a person for a ruling')
    .requiredOption('--note <why>', 'record why the question needs a person to rule')
    .allowUnknownOption(true)
    .action((id, options, command) => relayByIdentifier(id, command, options))
  registerWaitingCommand(program)
  describedCommand(program, 'peek <id>', 'show a run summary and its recent events')
    .option('--events <value>', 'include this many recent events')
    .option('--json', 'write the run summary as JSON')
    .allowExcessArguments(false)
    .action((id, options) =>
      peekCommand(
        localRunId(id),
        {
          events: options.events === undefined ? undefined : Number(options.events),
          json: Boolean(options.json),
        },
        presentation,
      ),
    )
  registerRunResults(program)
  describedCommand(program, 'wait <ids...>', 'wait for runs to reach a terminal state')
    .option('--timeout <value>', 'stop waiting after this duration')
    .action(async (ids, options) => waitByIdentifiers(ids, options))
  retryCommandDefinition(program).action((id, options) => {
    refuseRemovedFlags(options, 'run retry')
    return retryCommand(
      localRunId(id),
      { agent: options.agent, model: options.model, flags: runFlags(options) },
      presentation,
      keyedTurnOptions(options),
    )
  })
  answerCommandDefinition(program).action((id, message, options, command) =>
    answerByIdentifier(id, message, command, options),
  )
  continueCommandDefinition(program).action(async (_id, _message, options, command) => {
    refuseRemovedFlags(options, 'run continue')
    const parsed = parseContinueArgs(rawArgv(command).slice(1), CONTINUE_USAGE)
    const defaultFindings = (await import('../review/review-continuation-findings.ts'))
      .continuationFindingsForRun
    return continueCommand(
      localRunId(parsed.identifier),
      parsed,
      Boolean(options.findings),
      runFlags(options),
      presentation,
      (runId, message) =>
        (dependencies.continuationFindingsForRun ?? defaultFindings)(db(), runId, message),
      dependencies.continueCommandDependencies,
      keyedTurnOptions(options),
    )
  })
  registerDoCommand(program)
  const gate = program.command('gate').description('run or inspect recorded project gates')
  gate
    .command('run')
    .description('run the registered project gate in this checkout and record a gate_execution row')
    .allowExcessArguments(false)
    .action(runGateCommand)
  gate
    .command('passed <commit>')
    .description('exit zero when this project has a passing gate recorded for the exact commit')
    .allowExcessArguments(false)
    .action((commit) => {
      const result = passingGateForArgument(commit)
      log(formatPassingGate(result))
      presentation.setExitCode(result.gateNumber === null ? 1 : 0)
    })
  describedCommand(program, 'pick <job>', 'preview the agent selected for a job')
    .option('--agent <value>', 'select this agent if it is eligible')
    .option('--avoid <value>', 'exclude this agent from the preview')
    .option('--distinct-from <value>', 'exclude the model used by this run')
    .option('--stack <value>', 'evaluate routing for this project stack')
    .option('--lens <value>', 'evaluate routing for this review lens')
    .allowExcessArguments(false)
    .action((job, options) =>
      pickPreviewCommand(productArgv('pick', [job], options), {
        error: console.error,
        log,
        printRunId: (id) => write(`${formatReference('run', id)}\n`),
        cwd: process.cwd,
      }),
    )
  registerMcpServers(program)
  registerMachineAttentionCommands(program)
  registerCloseOut(program)
  describedCommand(program, 'spawns', 'report subagent spawn-gate decisions')
    .option('--limit <value>', 'show this many recent spawn decisions')
    .allowExcessArguments(false)
    .action((options) => spawnsCommand(Number(options.limit ?? 15), presentation))
  describedCommand(program, 'pending', 'list your runs awaiting verdicts or comparisons')
    .allowExcessArguments(false)
    .action(() => pendingCommand(pairHint, presentation))
  registerMetricCommands(program)
  program
    .command('epic <key>')
    .option('--json', 'write the scoreboard as JSON')
    .allowExcessArguments(false)
    .action((key, options) => epicAction(key, Boolean(options.json), presentation))
  describedCommand(program, 'jobs', 'list jobs and their capability requirements')
    .option('--json', 'write the job catalogue as JSON')
    .allowExcessArguments(false)
    .action((options) => jobsCommand(Boolean(options.json), presentation))
  registerAgentCatalogueCommands(program, dependencies.agentCommand, dependencies.agentsCommand)
}
