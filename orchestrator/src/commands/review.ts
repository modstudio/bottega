// concern: cli
/** Registers review and confinement adapters. Must not own their behavior. */

import type { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { refusal, renderRefusal } from '../../../shared/refusal.ts'
import { resolveReviewCommandCwd } from '../review/review-command-cwd.ts'
import { checkReviewCommandTarget, reviewListCommandSpace } from '../review/review-command-space.ts'
import { amendReviewFindingCommand } from '../review/review-finding-amend-command.ts'
import { restoreReviewFindingsCommand } from '../review/review-finding-restore.ts'
import { recordArchitectReadCommand } from '../review/review-read.ts'
import {
  projectReviewRecordInputRefusal,
  recordProjectReviewCommand,
} from '../review/review-record-command.ts'
import { reviewBudgetCommand } from '../review/review-round-budget.ts'
import { scopeProposalReviewCommand } from '../review/review-scope-proposal-command.ts'
import { restoreReviewTriageCommand } from '../review/review-triage-restore.ts'
import {
  policyReviewFunnelCommand,
  rebaseCarryReviewFunnelCommand,
  replayReviewFunnelCommand,
  reportReviewFunnelCommand,
} from '../review-funnel/review-funnel-commands.ts'
import { CONFINEMENT_RUN_WINDOW_DAYS } from '../run/run-confinement-constants.ts'
import { loadSubscriptionCostContext } from '../run/run-subscription-prices.ts'
import { type CliFlags, log, optionFlags } from './support.ts'

const CLEAR_USAGE = `${PLATFORM_SLUG} review confinement clear <run-id> --writer <text> --note <text> [--tip <current-tip>]`
const REPORT_USAGE = `${PLATFORM_SLUG} review confinement report [--agent <name>] [--job reading|writing|<job>] [--mcp [true|false]] [--since <ISO>] [--json]`

async function confinementReportCommand(flags: CliFlags): Promise<void> {
  const [agents, worker, jobs, filesystem, report, measurement, sandbox, count, database] =
    await Promise.all([
      import('../agent/agent-registry.ts'),
      import('../agent/worker-launch-env.ts'),
      import('../jobs/jobs.ts'),
      import('../sandbox/confinement-filesystem-probe.ts'),
      import('../sandbox/confinement-report.ts'),
      import('../sandbox/confinement-run-measurement.ts'),
      import('../sandbox/sandbox.ts'),
      import('../run/run-confinement-count.ts'),
      import('../database/db.ts'),
    ])
  const lens = sandbox.readonlyLensReportInputs(process.env)
  const rows = report.reportConfinement({
    agents: Object.values(agents.AGENTS).map((agent) => ({
      name: agent.name,
      harness: worker.workerHarnessName(agent),
      enabled: agent.enabled !== false,
      readsRepo: agent.caps.readsRepo,
      writesRepo: agent.caps.writesRepo,
      mcp: agent.caps.mcp,
      transport: agent.defaultTransport,
    })),
    parentEnvNames: Object.keys(process.env),
    sandboxOverride: process.env.BOTTEGA_SANDBOX,
    srtDenyRead: lens.denyRead,
    envFilePaths: lens.envFilePaths,
    keychainPaths: lens.keychainPaths,
    agent: flags.flag('agent'),
    job: report.parseConfinementJobSelector(flags.flag('job'), jobs.JOBS),
    mcp: report.parseConfinementMcpSelector(flags.has('mcp'), flags.flag('mcp')),
  })
  const probes = await filesystem.runConfinementFilesystemProbes()
  const runMeasurement = count.countRunConfinement(database.db(), flags.flag('since'))
  if (flags.has('json')) {
    log(JSON.stringify({ rows, filesystemProbes: probes, readOnlyRuns: runMeasurement }))
    return
  }
  for (const line of report.formatConfinementReport(rows, false)) log(line)
  log('')
  for (const line of filesystem.formatConfinementFilesystemProbes(probes)) log(line)
  log('')
  for (const line of measurement.formatConfinementRunMeasurement(runMeasurement)) log(line)
}

const reviewPresentation = {
  log,
}

type ReviewCommands = typeof import('../review/review-commands.ts')
type ReviewCommandName = {
  [Name in keyof ReviewCommands]: ReviewCommands[Name] extends (...args: never[]) => unknown
    ? Name
    : never
}[keyof ReviewCommands]
const lazyReviewCommand =
  <Name extends ReviewCommandName>(name: Name) =>
  async (
    ...args: Parameters<ReviewCommands[Name]>
  ): Promise<Awaited<ReturnType<ReviewCommands[Name]>>> => {
    const commands = await import('../review/review-commands.ts')
    return await (
      commands[name] as unknown as (
        ...values: Parameters<ReviewCommands[Name]>
      ) => ReturnType<ReviewCommands[Name]>
    )(...args)
  }

const calibrationReviewCommand = lazyReviewCommand('calibrationReviewCommand')
const completeReviewCommand = lazyReviewCommand('completeReviewCommand')
const coverageAuditReviewCommand = lazyReviewCommand('coverageAuditReviewCommand')
const listReviewCommand = lazyReviewCommand('listReviewCommand')
const pinsReviewCommand = lazyReviewCommand('pinsReviewCommand')
const recordReviewCommand = lazyReviewCommand('recordReviewCommand')
const showReviewCommand = lazyReviewCommand('showReviewCommand')
const triageReviewCommand = lazyReviewCommand('triageReviewCommand')
const yieldReviewCommand = lazyReviewCommand('yieldReviewCommand')

async function tierReviewCliCommand(
  argv: string[],
  flags: CliFlags,
  { log }: ReviewPresentation,
): Promise<void> {
  const { printReviewTier, reviewTierCommandOutput } = await import('../review/review-commands.ts')
  const value = argv[2]
  if (!value) throw new Error(`${PLATFORM_SLUG} review tier <branch|run-id|from..to> [--json]`)
  const result = await reviewTierCommandOutput(value, resolveReviewCommandCwd(flags.flag('cwd')))
  const json = flags.has('json')
  const verdict = result.output.funnel_verdict
  const creditsCeilingWork =
    result.output.credited_by_architect_read.lenses.length > 0 ||
    result.output.credited_by_architect_read.secondOpinion !== undefined
  const ceilingGuidance =
    json || !verdict.budget.atCeiling
      ? null
      : verdict.next.action === 'record-read' && creditsCeilingWork
        ? renderRefusal(
            refusal(
              'review.round-ceiling-reached',
              'review round ceiling reached: the architect rules after reading this exact change',
              {
                kind: 'edit',
                text: verdict.remedy,
              },
            ),
          )
        : `review round ceiling reached: ${verdict.remedy}`
  printReviewTier(result.output, json, ceilingGuidance, log)
}

function reviewArgv(command: Command): string[] {
  return ['review', command.name(), ...command.args]
}

function reviewFlags(command: Command): CliFlags {
  return optionFlags(command.opts())
}

type ReviewPresentation = typeof reviewPresentation
type ReviewHandler = (
  argv: string[],
  flags: CliFlags,
  presentation: ReviewPresentation,
) => void | Promise<void>
type ReviewRunner = (command: Command, handler: ReviewHandler) => void | Promise<void>

async function runReviewCommand(
  command: Command,
  handler: ReviewHandler,
  presentation = reviewPresentation,
): Promise<void> {
  const flags = reviewFlags(command)
  await checkReviewCommandTarget(command.name(), command.args, flags.flag('cwd'))
  return handler(reviewArgv(command), flags, presentation)
}

function registerReviewQueries(review: Command, run: ReviewRunner): void {
  review
    .command('list')
    .description('list recorded reviews and their triage state')
    .allowExcessArguments(true)
    .option('--project <value>', 'include only reviews for this project')
    .option('--since <value>', 'include reviews recorded at or after this ISO datetime')
    .option('--open', 'include only incomplete reviews')
    .option('--complete', 'include only completed reviews')
    .option('--json', 'write the review rows as JSON')
    .action((_options, command) =>
      run(command, async (_argv, flags, output) =>
        listReviewCommand(flags, output, await reviewListCommandSpace(flags.flag('project'))),
      ),
    )

  review
    .command('show')
    .description('show one review with its lenses, grading, and findings')
    .allowExcessArguments(true)
    .argument('[id]', 'local review id')
    .option('--json', 'write the review as JSON')
    .action((_id, _options, command) => run(command, showReviewCommand))

  review
    .command('yield')
    .description('report the measured yield of completed review evidence')
    .allowExcessArguments(true)
    .option('--project <value>', 'include only evidence for this project')
    .option('--since <value>', 'include evidence recorded at or after this ISO datetime')
    .option('--until <value>', 'include evidence recorded before this ISO datetime')
    .option('--task <value>', 'include only evidence attributed to this task')
    .option('--key <value>', 'alias for --task')
    .option('--lens <value>', 'include only evidence from this lens')
    .option('--agent <value>', 'include only evidence from this agent')
    .option('--json', 'write the yield report as JSON')
    .action((_options, command) =>
      run(command, async (_argv, flags, output) => {
        const space = await reviewListCommandSpace(flags.flag('project'))
        await yieldReviewCommand(flags, output, await loadSubscriptionCostContext(), space)
      }),
    )

  review
    .command('scope-proposal')
    .description('propose path scopes for currently unscoped review lenses')
    .allowExcessArguments(true)
    .option('--json', 'write the scope proposal as JSON')
    .action((_options, command) =>
      run(command, async (_argv, flags, output) =>
        scopeProposalReviewCommand(
          flags,
          output,
          await reviewListCommandSpace(flags.flag('project')),
        ),
      ),
    )

  review
    .command('tier')
    .description('classify review tier and round budget for a branch, task, run, or range')
    .addHelpText(
      'after',
      '\nan explicit range keeps its from; a branch or run target uses the merge-base with origin/<landing branch>',
    )
    .allowExcessArguments(true)
    .argument('[target]', 'branch, task key, run id, or from..to range')
    .option('--cwd <value>', 'resolve the target from this project checkout')
    .option('--json', 'write the classification as JSON')
    .action((_target, _options, command) => run(command, tierReviewCliCommand))

  registerReviewFunnel(review, run)

  review
    .command('coverage-audit')
    .description('audit completed reviews whose evidence covered trunk')
    .allowExcessArguments(true)
    .option('--json', 'write the audit as JSON')
    .action((_options, command) =>
      run(command, async (_argv, flags, output) =>
        coverageAuditReviewCommand(
          flags,
          output,
          await reviewListCommandSpace(flags.flag('project')),
        ),
      ),
    )
}

function registerReviewFunnel(review: Command, run: ReviewRunner): void {
  const funnel = review.command('funnel').description('inspect and replay review-funnel decisions')
  funnel
    .command('report')
    .description('report review-funnel outcomes by project and stack')
    .option('--json', 'write the report as JSON')
    .action((_options, command) =>
      run(command, async (_argv, flags, output) =>
        reportReviewFunnelCommand(
          flags,
          output,
          await reviewListCommandSpace(flags.flag('project')),
        ),
      ),
    )
  funnel
    .command('rebase-carry')
    .description('report past rebase changed-file re-owes under exact-hunks carry')
    .option('--json', 'write the report as JSON')
    .action((_options, command) =>
      run(command, async (_argv, flags, output) =>
        rebaseCarryReviewFunnelCommand(
          flags,
          output,
          await reviewListCommandSpace(flags.flag('project')),
        ),
      ),
    )
  funnel
    .command('replay')
    .description('replay logged facts through a policy')
    .option('--policy <version>', 'stored review-funnel-policy revision or builtin')
    .option('--policy-file <path>', 'unsaved candidate policy JSON file')
    .option('--json', 'write replay differences as JSON')
    .action((_options, command) =>
      run(command, (_argv, flags, output) => replayReviewFunnelCommand(flags, output)),
    )
  funnel
    .command('policy')
    .description('show or set the global review-funnel policy')
    .option('--set <json-file>', 'validate and set a policy JSON file')
    .action((_options, command) =>
      run(command, (_argv, flags, output) => policyReviewFunnelCommand(flags, output)),
    )
}

function registerReviewEvidence(review: Command, run: ReviewRunner): void {
  review
    .command('record')
    .description('record one review from one or more completed lens runs')
    .allowExcessArguments(true)
    .argument('[run-id...]', 'run ids containing review-contract output')
    .action((_runIds, _options, command) => run(command, recordReviewCommand))

  review
    .command('triage')
    .description('set the disposition of one finding on an incomplete review')
    .allowExcessArguments(true)
    .argument('[review-id]', 'local review id')
    .argument('[finding]', 'finding ordinal')
    .argument('[disposition]', 'accepted, modified, rejected, or skipped')
    .option('--category <value>', 'record the rejection category')
    .option('--severity <value>', 'record the triaged severity')
    .action((_reviewId, _finding, _disposition, _options, command) =>
      run(command, triageReviewCommand),
    )

  review
    .command('distinct')
    .description('record that two suggested duplicate findings are different defects')
    .addHelpText(
      'after',
      `\nuse it to answer no to a suggested duplicate; answer yes with ${PLATFORM_SLUG} score --duplicate\nrefuses a finding the run does not have (use the ordinal shown for it) and a pair already linked by --duplicate\nexample: ${PLATFORM_SLUG} review distinct 12#1 11#2`,
    )
    .argument('<a>', '<run>#<finding-number>')
    .argument('<b>', '<run>#<finding-number>')
    .action(async (a: string, b: string) => {
      const [{ recordFindingPairDistinct }, database] = await Promise.all([
        import('../typed-question/finding-distinct.ts'),
        import('../database/db.ts'),
      ])
      database.writableDb()
      recordFindingPairDistinct(a, b)
      log('findings recorded as distinct')
    })

  review
    .command('complete')
    .description('mark a fully triaged review complete')
    .allowExcessArguments(true)
    .argument('[review-id]', 'local review id')
    .action((_reviewId, _options, command) => run(command, completeReviewCommand))

  review
    .command('pins')
    .description('list or prune the refs that pin reviewed commits')
    .allowExcessArguments(true)
    .option('--prune', 'delete pins whose reviews are landed or superseded')
    .action((_options, command) =>
      run(command, (_argv, flags, output) => pinsReviewCommand(flags, output)),
    )

  review
    .command('calibration')
    .description('show reviewer precision and grading distributions')
    .allowExcessArguments(true)
    .argument('[lens]', 'lens id for one calibration cell')
    .argument('[agent]', 'agent name for one calibration cell')
    .argument('[model]', 'model name for one calibration cell')
    .option('--json', 'write calibration evidence as JSON')
    .action((_lens, _agent, _model, _options, command) => run(command, calibrationReviewCommand))
}

function registerReviewOperations(review: Command, run: ReviewRunner): void {
  review
    .command('read')
    .description("record the branch owner's architectural read of the current change")
    .allowExcessArguments(true)
    .option('--cwd <value>', 'measure the change in this checkout')
    .option('--sha <value>', 'record this branch tip instead of HEAD')
    .option('--note <value>', 'one-line account of the architectural read')
    .action((_options, command) =>
      run(command, (argv, flags, output) => recordArchitectReadCommand(argv, flags, output)),
    )

  review
    .command('budget')
    .description('report review lineages whose eligible review rounds exceed their tier ceiling')
    .allowExcessArguments(true)
    .option('--since <value>', 'include reviews at or after this ISO date')
    .option('--json', 'write the budget report as JSON')
    .action((_options, command) =>
      run(command, async (argv, flags, output) =>
        reviewBudgetCommand(argv, flags, output, await reviewListCommandSpace()),
      ),
    )

  review
    .command('project-record')
    .description("run the project's declared review-record command")
    .allowExcessArguments(true)
    .argument('[branch]', 'reviewed branch')
    .option('--cwd <value>', 'project worktree in which to run the record command')
    .option('--reason <value>', 'one-line reason for the review record')
    .action((branch, _options, command) =>
      run(command, (_argv, flags, output) => {
        if (command.args.length !== 1) {
          throw new Error(
            projectReviewRecordInputRefusal(
              command.args.length === 0
                ? 'the reviewed branch is required'
                : `exactly one reviewed branch is expected; got ${command.args.length} arguments`,
            ),
          )
        }
        recordProjectReviewCommand(branch, flags.flag('cwd'), flags.flag('reason'), output)
      }),
    )

  review
    .command('amend')
    .description('amend the disposition of a finding on a completed review')
    .allowExcessArguments(true)
    .argument('[review-id]', 'local review id')
    .argument('[finding]', 'finding ordinal')
    .argument('[disposition]', 'accepted, modified, rejected, or skipped')
    .option('--category <value>', 'record the amended rejection category')
    .option('--severity <value>', 'record the amended triaged severity')
    .option('--reason <value>', 'explain why the completed finding is amended')
    .action((_reviewId, _finding, _disposition, _options, command) =>
      run(command, (argv, flags, output) => amendReviewFindingCommand(argv, flags, output)),
    )
}

function registerReviewRestore(
  review: Command,
  run: ReviewRunner,
  presentation: ReviewPresentation,
): void {
  review
    .command('restore-findings')
    .description(
      'report or restore missing review findings from retained outbox rows; superseded delivered history is pruned',
    )
    .allowExcessArguments(true)
    .option('--json', 'write the restore report as JSON')
    .option('--write', 'apply the reported finding restores')
    .option('--confirm-restore', 'confirm that finding rows may be restored')
    .option('--confirm-live-store <path>', 'confirm the exact live store path to restore')
    .action((_options, command) =>
      run(command, (argv, flags, output) => {
        if (argv.length !== 2) {
          throw new Error(
            `${PLATFORM_SLUG} review restore-findings [--json] [--write --confirm-restore] ` +
              '[--confirm-live-store <path>]',
          )
        }
        restoreReviewFindingsCommand(flags, output)
      }),
    )

  review
    .command('restore-triage')
    .description('restore missing triage on completed-review findings from outbox rows')
    .allowExcessArguments(true)
    .option('--dry-run', 'report triage that would be restored without writing')
    .option('--json', 'write the restore report as JSON')
    .action((_options, command) => {
      const argv = reviewArgv(command)
      if (argv.length !== 2)
        throw new Error(`${PLATFORM_SLUG} review restore-triage [--dry-run] [--json]`)
      restoreReviewTriageCommand(reviewFlags(command), presentation)
    })
}

function registerConfinement(program: Command): void {
  const confinement = program
    .command('confinement')
    .description('inspect or clear review-run confinement findings')
    .enablePositionalOptions()
    .allowExcessArguments(false)
    .action(() => {
      throw new Error(`${CLEAR_USAGE}\n${REPORT_USAGE}`)
    })

  confinement
    .command('clear [run-id]')
    .description('clear one confinement finding with an architect ruling')
    .option('--writer <value>', 'name the writer whose change was inspected')
    .option('--note <value>', 'record the confinement ruling')
    .option('--tip <value>', 'record the current branch tip')
    .allowExcessArguments(false)
    .action(async (runId: string | undefined, options) => {
      const [{ clearConfinement }, database, identifier] = await Promise.all([
        import('../confinement/confinement-ruling.ts'),
        import('../database/db.ts'),
        import('../run/run-command-space.ts'),
      ])
      const flags = optionFlags(options)
      const id =
        runId === undefined ? null : await identifier.checkedRunIdentifier(runId, database.db())
      const writer = flags.flag('writer')?.trim()
      const note = flags.flag('note')?.trim()
      if (!id || !writer || !note) throw new Error(CLEAR_USAGE)
      clearConfinement(id, { writer, note, tip: flags.flag('tip')?.trim() ?? null }, { log })
    })

  confinement
    .command('report')
    .description('report sandbox inputs and execute real filesystem probes')
    .option('--agent <value>', 'include only this agent')
    .option('--job <value>', 'report a reading, writing, or named job')
    .option('--mcp [value]', 'filter by whether MCP access is enabled')
    .option(
      '--since <value>',
      `count read-only runs since this ISO instant (default: ${CONFINEMENT_RUN_WINDOW_DAYS} days)`,
    )
    .option('--json', 'write the report as JSON')
    .allowExcessArguments(false)
    .action(async (options) => {
      await confinementReportCommand(optionFlags(options))
    })
}

export function register(program: Command, presentation = reviewPresentation): void {
  const run: ReviewRunner = (command, handler) => runReviewCommand(command, handler, presentation)
  const review = program
    .command('review')
    .description('inspect, record, triage, and maintain review evidence')
    .allowExcessArguments(true)
    .allowUnknownOption(true)
    .action(() => {
      const sub = review.args[0]
      throw new Error(
        `unknown: ${PLATFORM_SLUG} review${sub ? ` ${sub}` : ''}. Try tier | yield | scope-proposal | record | project-record | triage | complete | calibration | restore-findings | restore-triage`,
      )
    })

  registerReviewQueries(review, run)
  registerReviewEvidence(review, run)
  registerReviewOperations(review, run)
  registerReviewRestore(review, run, presentation)
  for (const command of review.commands) command.allowUnknownOption(false)
  registerConfinement(program)
}
