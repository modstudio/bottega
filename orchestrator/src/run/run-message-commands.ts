// concern: run-control
/** Owns answer, retry, and continuation command behavior. Must not know CLI grammar. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { requestedSpace } from '../../../shared/command-space.ts'
import { LateWorkflowRulingResultSchema } from '../../../shared/orch-contract.ts'
import { AGENTS } from '../agent/agent-registry.ts'
import { resumePromptByteLimit } from '../agent/agents.ts'
import {
  ANSWER_WORKING_FORMS,
  assertWorkerText,
  bareQuestionSelector,
  CONTINUE_WORKING_FORMS,
  type ContinueArgs,
  parseAnswerChannelArgs,
  parseAnswerTextSources,
  questionOperatorFlag,
  readMessageText,
  readWorkerFile,
} from '../cli/args.ts'
import { db } from '../database/db.ts'
import {
  admitKeyedTurn,
  recordKeyedTurnOverride,
} from '../dispatch/keyed-run-cursor-admission-adapter.ts'
import type { ContextMomentOutput } from '../doc/context-moment.ts'
import { applyContextMoment, type ContextMomentPorts } from '../doc/context-moment-adapter.ts'
import { newestTurnOutputPath } from '../evidence/evidence-query.ts'
import { jobTakesFidelity } from '../jobs/job-fidelity.ts'
import { JOBS } from '../jobs/jobs.ts'
import { localRowCommandSpace, localRowSpaceFilter } from '../record/local-row-command-space.ts'
import {
  parseForOverrideArgs,
  requireUserForBinding,
} from '../refusal-override/override-binding.ts'
import {
  REVIEW_COVERAGE,
  REVIEW_LIMITS,
  REVIEW_OVERLAP,
  REVIEW_REPRODUCED,
} from '../review/review-vocabulary.ts'
import { refusalScoreGuidanceFromPath } from '../score/refusal-guidance.ts'
import { answeredQuestionContextMoments } from '../workflow/workflow-context-moment.ts'
import { renewTaskClaim } from '../workflow/workflow-task-claim.ts'
import { answerValueArgs } from './answer-value-args.ts'
import { cursorTreeAttribution, cursorWorktreeForBinding } from './cursor-tree-adapter.ts'
import { checkQuestionCommandSpace } from './question-command-space.ts'
import { parseQuestionIdentifier, resolveQuestionIdentifier } from './question-identifier.ts'
import { answerClosedWorkflowQuestion } from './question-mutation.ts'
import { rulingAttributionDecision } from './question-vocabulary.ts'
import { rulingFileOfferLines } from './ruling-file-text.ts'
import { type AnswerRunInput, answerRun, retryRun } from './run-answer.ts'
import {
  continueRun,
  type RunControlPresentation,
  reportContinuedRun,
  reportsBeforeFollow,
} from './run-control.ts'
import { repairAskingTurns } from './run-liveness.ts'

type Flags = { detach: boolean; follow: boolean; quiet: boolean }
type Presentation = { printRunId(id: string): void }
export type ContinueCommandDependencies = {
  continueRun: typeof continueRun
  reportContinuedRun: typeof reportContinuedRun
  admitKeyedTurn?: typeof admitKeyedTurn
  recordKeyedTurnOverride?: typeof recordKeyedTurnOverride
  renewTaskClaim?: typeof renewTaskClaim
}

const continueCommandDependencies: ContinueCommandDependencies = { continueRun, reportContinuedRun }

type KeyedTurnCommandOptions = { cursor?: number }

type KeyedTurnCommandDependencies = {
  admitKeyedTurn?: typeof admitKeyedTurn
  recordKeyedTurnOverride?: typeof recordKeyedTurnOverride
  answerRun?: typeof answerRun
  retryRun?: typeof retryRun
}

const defaultKeyedTurnOptions: KeyedTurnCommandOptions = {}

const duration = (ms: number | null | undefined): string => {
  if (ms == null) return '—'
  const seconds = ms / 1000
  if (seconds < 60) return `${seconds.toFixed(1)}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${String(Math.round(seconds % 60)).padStart(2, '0')}s`
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`
}
const scoreSuffix = (jobName: string) =>
  (jobTakesFidelity(jobName) ? ' [drifted|partial|faithful]' : '') +
  (JOBS[jobName]?.findings
    ? ` [--reproduced ${REVIEW_REPRODUCED.join('|')}] [--coverage ${REVIEW_COVERAGE.join('|')}] [--limits ${REVIEW_LIMITS.join('|')}] [--overlap ${REVIEW_OVERLAP.join('|')}]`
    : '')
const scoreHint = (id: string, jobName: string, parent: string | null) => {
  const refusal = refusalScoreGuidanceFromPath(newestTurnOutputPath(db(), parent ?? id), jobName)
  return (
    `${PLATFORM_SLUG} score ${parent ?? id} <none|partial|full> [wrong|mixed|right]${scoreSuffix(jobName)} --note "..."` +
    (parent ? `   # the whole conversation, not turn ${id}` : '') +
    (refusal ? `\n  ${refusal}` : '')
  )
}
const argvResumeLimit = (agentName: string) =>
  AGENTS[agentName]?.resumeArgv ? resumePromptByteLimit(AGENTS[agentName]!) : undefined
const controlPresentation = (presentation: Presentation): RunControlPresentation => ({
  dur: duration,
  scoreHint,
  argvResumeLimit,
  printRunId: presentation.printRunId,
})
export const answerRunHelpers = (presentation: Presentation) => ({
  argvResumeLimit,
  assertWorkerText,
  readWorkerFile,
  readMessageText,
  presentation: controlPresentation(presentation),
  renewTaskClaim,
})

const questionIdentifiers = (argv: string[]): string[] =>
  argv.flatMap((argument) => {
    const identifier = bareQuestionSelector(argument)
    return identifier === null ? [] : [identifier]
  })

/** `--for-override` binds a ruling the user gave, so some ruling must carry the user's attribution. */
function requireOperatorForBinding(
  code: string | null,
  fromOperator: boolean,
  rulings: AnswerRunInput['rulings'],
): void {
  const attributed =
    fromOperator || (Array.isArray(rulings) && rulings.some((ruling) => ruling.fromOperator))
  requireUserForBinding(code, attributed)
}

/** Each `--from-operator-q<id>` must accompany the `--q<id>` ruling it attributes. */
function requireAttachedOperatorFlags(
  operatorQuestionIds: { identifier: string; questionId: string }[],
  rulings: AnswerRunInput['rulings'],
): void {
  const ruled = new Set(Array.isArray(rulings) ? rulings.map((ruling) => ruling.questionId) : [])
  const unattached = operatorQuestionIds.filter(({ questionId }) => !ruled.has(questionId))
  if (unattached.length) {
    throw new Error(
      `${unattached.map(({ identifier }) => questionOperatorFlag(identifier)).join(', ')} must accompany the matching --q<id> ruling\n` +
        `nothing was stored\nworking forms:\n${ANSWER_WORKING_FORMS}`,
    )
  }
}

async function resolveAnswerSources<T, U>(
  sources: readonly T[],
  resolve: (source: T) => Promise<U>,
) {
  if (requestedSpace() === undefined) return Promise.all(sources.map(resolve))
  const values: U[] = []
  for (const source of sources) values.push(await resolve(source))
  return values
}

export async function answerInputFromArgv(
  argv: string[],
  recordOnly: boolean,
  json: boolean,
  flags: Flags,
  helpers: Pick<ReturnType<typeof answerRunHelpers>, 'readWorkerFile' | 'readMessageText'>,
  refusedOptions?: Readonly<Record<string, string>>,
): Promise<AnswerRunInput> {
  const valueArgs = answerValueArgs(argv, questionIdentifiers(argv))
  const channelArgs = parseAnswerChannelArgs(valueArgs.argv)
  const bound = parseForOverrideArgs(channelArgs.argv)
  const parsed = parseAnswerTextSources(bound.argv, refusedOptions)
  const fromOperator = bound.argv.includes('--from-operator')
  const operatorQuestionIds = await resolveAnswerSources(
    parsed.fromOperatorIds ?? [],
    async (identifier) => ({
      identifier,
      questionId: await resolveQuestionIdentifier(db(), identifier),
    }),
  )
  let rulings: AnswerRunInput['rulings']
  let allowPartialRecordOnly = false
  const cliRuling = (text: string) => {
    assertWorkerText(text, 'ruling', ANSWER_WORKING_FORMS)
    return text
  }
  if (parsed.byId.length) {
    if (parsed.commandFile !== undefined || parsed.positionals.length) {
      throw new Error(
        'pass --file next to each --q<id>, not as a command-level flag or positional alongside --q\n' +
          `working forms:\n${ANSWER_WORKING_FORMS}`,
      )
    }
    rulings = await resolveAnswerSources(parsed.byId, async (source) => {
      const parsedIdentifier = parseQuestionIdentifier(source.identifier)
      if (parsedIdentifier.kind === 'record-id') allowPartialRecordOnly = true
      const questionId = await resolveQuestionIdentifier(db(), source.identifier)
      const perQuestion = operatorQuestionIds.some(
        (operatorQuestion) => operatorQuestion.questionId === questionId,
      )
      const attribution = rulingAttributionDecision(fromOperator, perQuestion)
      if (attribution.kind === 'conflict') {
        throw new Error(
          `--from-operator cannot be combined with ${questionOperatorFlag(source.identifier)}; use --from-operator for every ruling or ${questionOperatorFlag('<id>')} for individual rulings`,
        )
      }
      return {
        questionId,
        text: cliRuling(
          source.file !== undefined ? helpers.readWorkerFile(source.file) : source.text!,
        ),
        ...(source.identifier === valueArgs.questionIdentifier
          ? { typedValue: valueArgs.raw }
          : {}),
        fromOperator: attribution.kind === 'operator',
      }
    })
  } else if (
    parsed.commandFile !== undefined ||
    (!parsed.positionals.length && !process.stdin.isTTY)
  ) {
    rulings =
      valueArgs.raw !== undefined && parsed.commandFile === undefined && !parsed.positionals.length
        ? cliRuling(valueArgs.raw)
        : cliRuling(
            (await helpers.readMessageText({
              missing: 'no ruling: pass it as an argument, via --file, or on stdin',
              exclusive: 'pass the ruling either positionally or with --file, not both',
              sources: parsed,
            })) ?? '',
          )
  } else {
    rulings = cliRuling(parsed.positionals.join(' ') || valueArgs.raw || '')
  }
  requireOperatorForBinding(bound.code, fromOperator, rulings)
  requireAttachedOperatorFlags(operatorQuestionIds, rulings)
  return {
    rulings,
    allowPartialRecordOnly,
    fromOperator: Array.isArray(rulings) ? false : fromOperator,
    forOverride: bound.code,
    channel: channelArgs.channel,
    recordOnly,
    json,
    flags,
    ...(valueArgs.raw !== undefined && typeof rulings === 'string'
      ? { typedValue: valueArgs.raw }
      : {}),
  }
}

export async function retryCommand(
  id: string,
  options: { agent?: string; model?: string; flags: Flags },
  presentation: Presentation,
  admission: KeyedTurnCommandOptions = defaultKeyedTurnOptions,
  dependencies: KeyedTurnCommandDependencies = {},
): Promise<void> {
  const admissionResult = await (dependencies.admitKeyedTurn ?? admitKeyedTurn)({
    runId: id,
    turn: 'retry',
    ...admission,
  })
  const resumedId = await (dependencies.retryRun ?? retryRun)(id, options, {
    ...answerRunHelpers(presentation),
    binding: admissionResult.binding,
    cursorWorktree: await cursorWorktreeForBinding(
      admissionResult.binding,
      admissionResult.project,
    ),
    cursorTreeAttribution,
  })
  ;(dependencies.recordKeyedTurnOverride ?? recordKeyedTurnOverride)(
    resumedId,
    admissionResult.warning,
  )
}

export async function repairCommandAskingTurns(id: string) {
  const database = db()
  const now = new Date().toISOString()
  if (requestedSpace() === undefined) {
    repairAskingTurns(database, now)
    return
  }
  const root =
    database
      .query<{ id: string }, [string]>(
        'SELECT COALESCE(parent_run_record_id,record_id) id FROM run WHERE record_id=?',
      )
      .get(id)?.id ?? id
  const owner = localRowSpaceFilter('project_record_id', await localRowCommandSpace(database))
  const members = database
    .query<{ record_id: string }, (string | number)[]>(
      `SELECT record_id FROM run WHERE (record_id=? OR parent_run_record_id=?) AND ${owner.sql}`,
    )
    .all(root, root, ...owner.args)
  repairAskingTurns(database, now, new Set(members.map(({ record_id }) => record_id)))
}

export async function answerCommand(
  id: string,
  argv: string[],
  recordOnly: boolean,
  json: boolean,
  flags: Flags,
  presentation: Presentation,
  refusedOptions?: Readonly<Record<string, string>>,
  context?: { ports?: ContextMomentPorts; output?: ContextMomentOutput },
  dependencies: KeyedTurnCommandDependencies = {},
): Promise<void> {
  const helpers = answerRunHelpers(presentation)
  const input = await answerInputFromArgv(argv, recordOnly, json, flags, helpers, refusedOptions)
  await checkQuestionCommandSpace(
    Array.isArray(input.rulings) ? input.rulings.map(({ questionId }) => questionId) : [],
    id,
  )
  await repairCommandAskingTurns(id)
  const admissionResult = await (dependencies.admitKeyedTurn ?? admitKeyedTurn)({
    runId: id,
    turn: 'answer',
  })
  const { result, answeredQuestions: questions } = await (dependencies.answerRun ?? answerRun)(
    id,
    input,
    helpers,
  )
  ;(dependencies.recordKeyedTurnOverride ?? recordKeyedTurnOverride)(
    result.resumed_record_id ?? id,
    admissionResult.warning,
  )
  const answerByQuestion = new Map(
    Array.isArray(input.rulings)
      ? input.rulings.map((ruling) => [ruling.questionId, ruling.text] as const)
      : questions.map((question) => [question.recordId, input.rulings as string] as const),
  )
  if (json) console.log(JSON.stringify(result))
  else {
    for (const line of rulingFileOfferLines({
      questionIds: questions
        .filter((question) => question.fromOperator)
        .map((question) => question.number),
      operatorAttributed: true,
      json: false,
    })) {
      console.log(line)
    }
  }
  for (const moment of answeredQuestionContextMoments(questions, (recordId) =>
    answerByQuestion.get(recordId),
  )) {
    await applyContextMoment(moment, json, context?.output, context?.ports)
  }
}

export async function answerClosedWorkflowQuestionCommand(
  target: { questionRecordId: string; cursorRecordId: string },
  argv: string[],
  recordOnly: boolean,
  json: boolean,
  flags: Flags,
  presentation: Presentation,
  refusedOptions?: Readonly<Record<string, string>>,
): Promise<void> {
  const input = await answerInputFromArgv(
    argv,
    recordOnly,
    json,
    flags,
    answerRunHelpers(presentation),
    refusedOptions,
  )
  if (Array.isArray(input.rulings))
    throw new Error('a workflow question accepts one ruling; pass the ruling as the message')
  await checkQuestionCommandSpace([target.questionRecordId])
  await answerClosedWorkflowQuestion({
    questionId: target.questionRecordId,
    cursorId: target.cursorRecordId,
    ruling: input.rulings,
    fromOperator: input.fromOperator,
    forOverride: input.forOverride,
    channel: input.channel,
  })
  if (json)
    console.log(
      JSON.stringify(
        LateWorkflowRulingResultSchema.parse({
          outcome: 'recorded-late',
          question_record_id: target.questionRecordId,
        }),
      ),
    )
  else console.log(`Late ruling recorded on question ${target.questionRecordId}.`)
}

export async function continueCommand(
  id: string,
  parsed: ContinueArgs,
  includeFindings: boolean,
  flags: Flags,
  presentation: Presentation,
  renderFindings: (runId: string, message: string | undefined) => string,
  dependencies: ContinueCommandDependencies = continueCommandDependencies,
  admission: KeyedTurnCommandOptions = defaultKeyedTurnOptions,
): Promise<void> {
  const chain = db()
    .query('SELECT record_id, agent, parent_run_record_id FROM run WHERE record_id = ?')
    .get(id) as {
    record_id: string
    agent: string
    parent_run_record_id: string | null
  } | null
  const message = await readMessageText({
    missing: 'no message: pass it as an argument, via --file, or on stdin',
    exclusive: 'pass the message either positionally or with --file, not both',
    sources: parsed.sources,
  })
  assertWorkerText(
    message!,
    'message',
    CONTINUE_WORKING_FORMS,
    chain ? argvResumeLimit(chain.agent) : undefined,
  )
  const admissionResult = await (dependencies.admitKeyedTurn ?? admitKeyedTurn)({
    runId: id,
    turn: 'continue',
    ...admission,
  })
  const reportDetached = reportsBeforeFollow(flags)
    ? async (childId: string, jobName: string) => {
        return dependencies.reportContinuedRun(
          childId,
          jobName,
          flags,
          controlPresentation(presentation),
        )
      }
    : undefined
  await repairCommandAskingTurns(id)
  const resumed = await dependencies.continueRun(
    id,
    message,
    argvResumeLimit,
    includeFindings ? () => renderFindings(id, message) : undefined,
    {
      renewTaskClaim: dependencies.renewTaskClaim ?? renewTaskClaim,
      binding: admissionResult.binding,
      cursorWorktree: await cursorWorktreeForBinding(
        admissionResult.binding,
        admissionResult.project,
      ),
      cursorTreeAttribution,
      continuedWithFindings: includeFindings,
      reportDetached,
    },
  )
  ;(dependencies.recordKeyedTurnOverride ?? recordKeyedTurnOverride)(
    resumed.childId,
    admissionResult.warning,
  )
  if (!resumed.reported)
    await dependencies.reportContinuedRun(
      resumed.childId,
      resumed.job,
      flags,
      controlPresentation(presentation),
    )
}
