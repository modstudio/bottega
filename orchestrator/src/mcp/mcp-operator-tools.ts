import { requestedSpace } from '../../../shared/command-space.ts'
import { localRowCommandSpace } from '../record/local-row-command-space.ts'
import {
  checkQuestionCommandSpace,
  checkQuestionSpaceOwner,
} from '../run/question-command-space.ts'
import { checkedRunIdentifier } from '../run/run-command-space.ts'
// concern: operator-waiting
/** Registers MCP adapters for rulings recorded by a person. */

import type { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { FILING_DOC_SCOPES } from '../../../shared/docs.ts'
import {
  AnswerWaitingResultSchema,
  FileRulingResultSchema,
  type ListOpenQuestionsResult,
  ListOpenQuestionsResultSchema,
  OverturnRulingResultSchema,
} from '../../../shared/orch-contract.ts'
import { db } from '../database/db.ts'
import {
  admitKeyedTurn,
  recordKeyedTurnOverride,
} from '../dispatch/keyed-run-cursor-admission-adapter.ts'
import type { ContextMomentPorts } from '../doc/context-moment-adapter.ts'
import { getStoredDocRevision as getDocRevision } from '../doc/doc-revision-store.ts'
import { setDoc } from '../doc/docs.ts'
import { resolve } from '../identity/identity.ts'
import { identityContext } from '../identity/identity-context.ts'
import { operatorWaiting, relayQuestion } from '../operator/operator-waiting.ts'
import {
  forOverrideCodeSchema,
  requireUserForBinding,
} from '../refusal-override/override-binding.ts'
import { resolveQuestionIdentifier } from '../run/question-identifier.ts'
import { rulingAttributionDecision } from '../run/question-vocabulary.ts'
import { fileRuling, type RulingFileStores } from '../run/ruling-file.ts'
import { overturnRuling } from '../run/ruling-overturn.ts'
import { answerRun } from '../run/run-answer.ts'
import { resolveRunIdentifier } from '../run/run-identifier.ts'
import { queryInbox } from '../run/run-inbox.ts'
import { answerRunHelpers, repairCommandAskingTurns } from '../run/run-message-commands.ts'
import { answeredQuestionContextMoments } from '../workflow/workflow-context-moment.ts'
import { fileNote } from './hub-notes.ts'
import { collectContextMomentReports, resultWithContextReports } from './mcp-context-reports.ts'

const text = (value: unknown) => ({
  content: [
    { type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value) },
  ],
})

const structured = <T extends Record<string, unknown>>(value: T) => ({
  ...text(value),
  structuredContent: value,
})

const identifier = z.union([z.number().int().positive(), z.string().min(1)])
const localRunId = (input: string | number) => resolveRunIdentifier(db(), input)
const localQuestionId = (input: string | number) => resolveQuestionIdentifier(db(), input)

async function relayByIdentifier(
  run: string | number,
  question: string | number | undefined,
  note: string,
) {
  const relayed = await relayQuestion(
    requestedSpace() === undefined ? localRunId(run) : await checkedRunIdentifier(run),
    question === undefined ? undefined : await localQuestionId(question),
    note,
    undefined,
    undefined,
    checkQuestionSpaceOwner,
  )
  return text({ question_id: relayed.id, record_id: relayed.recordId })
}

const relayQuestionTool = async (input: {
  run_record_id: string | number
  question_id?: string | number
  note: string
}) => relayByIdentifier(input.run_record_id, input.question_id, input.note)

async function listOpenQuestions(): Promise<ListOpenQuestionsResult> {
  const space = (await localRowCommandSpace())?.spaceId
  return ListOpenQuestionsResultSchema.parse({
    questions: (await queryInbox({ scope: 'session' }, undefined, undefined, space)).questions,
    waiting_on_operator: await operatorWaiting(undefined, space),
  })
}

const presentation = {
  printRunId: (_id: string) => {},
}

const rulingFileStores: RulingFileStores = {
  writeDoc: async (input) => {
    const doc = await setDoc(input)
    const revision = doc.revision ? getDocRevision(doc.revision) : null
    if (!revision) throw new Error('filed ruling document has no revision')
    return { id: doc.record_id, revision: revision.record_id, revisionNumber: revision.number }
  },
  fileNote,
}

const answerRulingSchema = z
  .object({
    question_id: identifier,
    ruling: z.string().trim().min(1).optional(),
    value: z.union([z.string(), z.boolean(), z.number().int()]).optional(),
    note: z.string().trim().min(1).optional(),
    from_operator: z.boolean().optional(),
  })
  .refine(
    ({ ruling, value, note }) => ruling !== undefined || value !== undefined || note !== undefined,
    'ruling, value, or note is required',
  )
  .strict()

async function resolveAnswerRulings(
  rulings: z.infer<typeof answerRulingSchema>[],
  commandFromOperator: boolean,
) {
  return Promise.all(
    rulings.map(async ({ question_id, ruling, value, note, from_operator: rulingFromOperator }) => {
      const attribution = rulingAttributionDecision(
        commandFromOperator,
        rulingFromOperator ?? false,
      )
      if (attribution.kind === 'conflict') {
        throw new Error(
          'from_operator cannot be combined with rulings[].from_operator; use the top-level field for every ruling or the per-ruling field for individual rulings',
        )
      }
      return {
        questionId: await localQuestionId(question_id),
        text: note ?? ruling ?? String(value),
        typedValue: value,
        fromOperator: attribution.kind === 'operator',
      }
    }),
  )
}

function registerAnswerQuestionsTool(
  server: McpServer,
  contextMomentPorts?: ContextMomentPorts,
): void {
  server.registerTool(
    'answer_questions',
    {
      description: 'Answer every open question on a run and resume it detached by default.',
      inputSchema: z.object({
        run_record_id: identifier,
        rulings: z.array(answerRulingSchema).min(1),
        from_operator: z.boolean().optional(),
        for_override: forOverrideCodeSchema.optional(),
        record_only: z.boolean().optional(),
      }),
      outputSchema: z.object(AnswerWaitingResultSchema.shape).strict(),
    },
    async ({ run_record_id, rulings, from_operator, for_override, record_only }) => {
      const resolved = await resolveAnswerRulings(rulings, from_operator ?? false)
      requireUserForBinding(
        for_override,
        resolved.some((ruling) => ruling.fromOperator),
      )
      const run = await resolve(run_record_id, identityContext(db()), 'run')
      if (requestedSpace() !== undefined) await checkedRunIdentifier(run.recordId)
      await checkQuestionCommandSpace(
        resolved.map(({ questionId }) => questionId),
        run.recordId,
      )
      const admission = await admitKeyedTurn({
        runId: run.recordId,
        turn: 'answer',
      })
      await repairCommandAskingTurns(run.recordId)
      const report = await answerRun(
        run.recordId,
        {
          rulings: resolved,
          fromOperator: false,
          forOverride: for_override ?? null,
          channel: 'mcp',
          recordOnly: record_only ?? false,
          json: true,
          flags: { detach: true, follow: false, quiet: true },
        },
        answerRunHelpers(presentation),
      )
      recordKeyedTurnOverride(report.result.resumed_record_id ?? run.recordId, admission.warning)
      const textByQuestion = new Map(
        resolved.map((ruling) => [ruling.questionId, ruling.text] as const),
      )
      const reports: string[] = []
      for (const moment of answeredQuestionContextMoments(report.answeredQuestions, (recordId) =>
        textByQuestion.get(recordId),
      )) {
        reports.push(...(await collectContextMomentReports(moment, contextMomentPorts)))
      }
      return {
        ...resultWithContextReports(report.result, reports),
        structuredContent: report.result,
      }
    },
  )
}

export function registerOperatorTools(
  server: McpServer,
  contextMomentPorts?: ContextMomentPorts,
): void {
  server.registerTool(
    'list_open_questions',
    {
      description:
        'List open questions this session owns or may answer, plus items waiting on the operator.',
      outputSchema: z.object(ListOpenQuestionsResultSchema.shape).strict(),
      annotations: { readOnlyHint: true },
    },
    async () => structured(await listOpenQuestions()),
  )
  registerAnswerQuestionsTool(server, contextMomentPorts)

  server.registerTool(
    'overturn_ruling',
    {
      description: 'Overturn an existing ruling with the same authority as the orch CLI.',
      inputSchema: z.object({
        question_id: identifier,
        because: z.string().trim().min(1),
        replacement: z.string().trim().min(1).optional(),
        from_operator: z.boolean().optional(),
      }),
      outputSchema: z.object(OverturnRulingResultSchema.shape).strict(),
    },
    async ({ question_id, because, replacement, from_operator }) => {
      const questionId = await localQuestionId(question_id)
      await checkQuestionCommandSpace([questionId])
      return structured(
        await overturnRuling({
          questionId,
          reason: because,
          replacement: replacement ?? null,
          fromOperator: from_operator ?? false,
        }),
      )
    },
  )

  server.registerTool(
    'file_ruling',
    {
      description: 'File an answered ruling as a doc or as a canon proposal note.',
      inputSchema: z.object({
        question_id: identifier,
        as: z.enum(['doc', 'canon']),
        scope: z.enum(FILING_DOC_SCOPES).optional(),
        subject: z.string().trim().min(1).optional(),
        title: z.string().trim().min(1).optional(),
        from_operator: z.boolean().optional(),
      }),
      outputSchema: z.object(FileRulingResultSchema.shape).strict(),
    },
    async ({ question_id, as, scope, subject, title, from_operator }) => {
      const questionId = await localQuestionId(question_id)
      await checkQuestionCommandSpace([questionId])
      return structured(
        await fileRuling(
          {
            questionId,
            as,
            scope,
            subject,
            title,
            fromOperator: from_operator ?? false,
            channel: 'mcp',
          },
          rulingFileStores,
        ),
      )
    },
  )

  server.registerTool(
    'relay_question',
    {
      description: 'Mark an open run question as waiting on the operator.',
      inputSchema: z.object({
        run_record_id: identifier,
        question_id: identifier.optional(),
        note: z.string().trim().min(1),
      }),
    },
    relayQuestionTool,
  )
}
