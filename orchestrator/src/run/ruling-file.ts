// concern: ruling-file
/** Files an answered ruling as a doc or canon-proposal note. Must not know CLI grammar. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { FILING_DOC_SCOPES, type FilingDocScope, resolveDocSubject } from '../../../shared/docs.ts'
import type { AnswerChannel } from '../../../shared/question-vocabulary.ts'
import { renderRefusal } from '../../../shared/refusal.ts'
import { callerIdentityRefusal } from '../caller-classification.ts'
import { dashboardCapabilityAuthorized } from '../dashboard-capability.ts'
import {
  callerIdentity,
  db,
  nowIso,
  sessionId,
  writableDb,
  writeTransaction,
} from '../database/db.ts'
import {
  mutateQuestion,
  requireQuestionMutationApplied,
} from '../question-store/question-store-mutation.ts'
import { questionById } from '../question-store/question-store-read.ts'
import type { TaskFlowRulingFileRow as QuestionRow } from '../workflow/task-flow-store.ts'
import { authorizeWorkflowQuestionMutation } from './question-mutation.ts'
import { questionRulingRemedy } from './question-ruling-remedy.ts'
import { flowStepLabel } from './question-vocabulary.ts'
import { requireSelfDeclaredAllowed } from './ruling-attribution.ts'
import {
  effectiveRuling,
  type FiledRulingKind,
  fileRulingDecision,
} from './ruling-file-authority.ts'
import {
  filedDocRef,
  renderCanonProposalNote,
  renderRulingFileText,
  rulingDocSlug,
  shortRulingTitle,
} from './ruling-file-text.ts'
import {
  adoptRunMutation,
  auditRunMutation,
  type RootAuthority,
  runMutationActor,
} from './run-authority.ts'
import { joinMutationReason, RUN_MUTATION_WINDOW_MS } from './run-mutation-owner.ts'
import { runUiOperatorRefusal } from './run-ui-operator-refusal.ts'

type RulingFileAs = 'doc' | 'canon'

type RulingFileDoc = {
  scope: string
  subject: string | null
  slug: string
  title: string
  body: string
  delivery: 'demand'
  reason: string
}

export type RulingFileStores = {
  writeDoc: (
    input: RulingFileDoc,
  ) => Promise<{ id: string; revision: string; revisionNumber: number }>
  fileNote: (
    input: { text: string; new: boolean },
    options?: { cwd?: string },
  ) => Promise<{ noteRecordId: string | null; noteLabel: string | null }>
}

export type FileRulingInput = {
  questionId: string
  as: RulingFileAs
  scope?: string
  subject?: string
  title?: string
  fromOperator: boolean
  channel: AnswerChannel
  dashboardAuthorized?: boolean
}

function requestedKind(as: RulingFileAs): FiledRulingKind {
  return as === 'canon' ? 'canon-proposal' : 'doc'
}

function filingScope(scope: string | undefined): FilingDocScope {
  const value = scope ?? 'project'
  if ((FILING_DOC_SCOPES as readonly string[]).includes(value)) return value as FilingDocScope
  throw new Error(`unknown doc scope "${value}"; valid scopes: ${FILING_DOC_SCOPES.join(', ')}`)
}

function decideFiling(
  row: QuestionRow,
  authority: RootAuthority,
  input: FileRulingInput,
  requested: FiledRulingKind,
) {
  return fileRulingDecision({
    answeredAt: row.answered_at,
    overturnedAt: row.overturned_at,
    replacement: row.replacement,
    filedAs: row.filed_as,
    requested,
    scope: input.scope,
    ...authority,
    fromOperator: input.fromOperator,
    channel: input.channel,
    sessionIdPresent: process.env.CLAUDE_CODE_SESSION_ID !== undefined,
    depthPresent: process.env.BOTTEGA_DEPTH !== undefined,
    dashboardAuthorized: input.dashboardAuthorized ?? dashboardCapabilityAuthorized(),
    runProject: row.repo,
    subject: input.subject,
    workflowAuthority:
      row.run_record_id === null
        ? { operator: input.fromOperator || input.channel === 'ui' }
        : undefined,
  })
}

function filingRefusal(
  row: QuestionRow,
  authority: RootAuthority,
  decision: ReturnType<typeof fileRulingDecision>,
): string | null {
  if (decision.kind === 'allow') return null
  if (decision.code === 'unanswered') {
    return (
      `question ${row.number} is unanswered and has no ruling to file; ` +
      `record its ruling first with ${questionRulingRemedy(row)}`
    )
  }
  if (decision.code === 'overturned-without-replacement') {
    return (
      `question ${row.number} was overturned without a replacement; ` +
      `file the replacement first with ${PLATFORM_SLUG} question ruling overturn ${row.number} --because ... --replacement "<ruling>"`
    )
  }
  if (decision.code === 'already-filed') {
    return (
      `question ${row.number} is already filed as ${row.filed_as} at ${filingDisplay(row)}; ` +
      `inspect that filing rather than filing again`
    )
  }
  if (decision.code === 'canon-direct') {
    return `canon is never written directly; file a canon proposal with ${PLATFORM_SLUG} question ruling file ${row.number} --as canon`
  }
  if (decision.code === 'operator-attribution') return renderRefusal(runUiOperatorRefusal())
  if (decision.code === 'dashboard-capability') {
    return '--channel ui requires the dashboard capability'
  }
  if (decision.code === 'session-marker') {
    return `--channel ui is refused when ${decision.actor} is set`
  }
  if (decision.code === 'foreign-project') {
    return (
      `${rulingOwnerLabel(row)} belongs to project ${row.repo ?? 'none'}; ` +
      `the owner path files within the run's own project. ` +
      `Pass --from-operator to file under another scope or subject`
    )
  }
  if (decision.code === 'owner-scope') {
    return `the owner path files rulings only at scope project; scope ${decision.scope} is filed by the operator: pass --from-operator`
  }
  return ownerRefusal(row, authority, decision)
}

function rulingOwnerLabel(row: QuestionRow): string {
  return (
    flowStepLabel(row.flow_number, row.flow_step) ??
    (row.run_record_id === null
      ? `workflow cursor ${row.workflow_cursor_record_id}`
      : `run ${row.root_id}`)
  )
}

function ownerRefusal(
  row: QuestionRow,
  authority: RootAuthority,
  decision: Exclude<ReturnType<typeof fileRulingDecision>, { kind: 'allow' }>,
): string {
  if (!decision.actor && !authority.actor)
    return (
      `${rulingOwnerLabel(row)} is owned by session ${decision.owner ?? authority.owner}; ` +
      callerIdentityRefusal(callerIdentity(), 'file its ruling')
    )
  return (
    `${rulingOwnerLabel(row)} is owned by session ${decision.owner ?? authority.owner}; ` +
    `current session ${decision.actor ?? authority.actor} cannot file its ruling ` +
    '(owner active within the window)'
  )
}

async function loadQuestion(questionId: string): Promise<QuestionRow> {
  const row = (await questionById(db(), questionId)) as QuestionRow | null
  if (!row)
    throw new Error(
      `no question ${questionId}; inspect question ids with ${PLATFORM_SLUG} question inbox --all`,
    )
  return row
}

function answererDisplay(row: QuestionRow): string | null {
  if (row.overturned_at !== null) return row.overturned_by_name
  return row.answered_by_name
}

const answererAttribution = (row: QuestionRow) => ({
  answerer: row.overturned_at !== null ? row.overturned_by : row.answered_by,
  answererName: answererDisplay(row),
})

function docSubject(
  scope: FilingDocScope,
  explicit: string | undefined,
  repo: string | null,
): string | null {
  return resolveDocSubject(scope, explicit, repo)
}

async function writeDocFiling(
  input: FileRulingInput,
  row: QuestionRow,
  body: string,
  stores: RulingFileStores,
): Promise<{ filed_ref: string; filed_record_id: string; filed_label: null }> {
  const scope = filingScope(input.scope)
  const title = input.title?.trim() || shortRulingTitle(row.question)
  const saved = await stores.writeDoc({
    scope,
    subject: docSubject(scope, input.subject, row.repo),
    slug: rulingDocSlug(title, row.number),
    title,
    body,
    delivery: 'demand',
    reason: `file ruling ${row.number}`,
  })
  return {
    filed_ref: filedDocRef(
      `${scope}/${docSubject(scope, input.subject, row.repo) ?? '_'}/${rulingDocSlug(title, row.number)}`,
      saved.revisionNumber,
    ),
    filed_record_id: saved.revision,
    filed_label: null,
  }
}

async function writeCanonProposal(
  row: QuestionRow,
  ruling: string,
  stores: RulingFileStores,
): Promise<{ filed_ref: null; filed_record_id: string; filed_label: string }> {
  if (row.run_record_id === null && !row.project_path) {
    throw new Error(
      `workflow project ${row.repo ?? 'unknown'} is not registered; register it with ${PLATFORM_SLUG} project add before filing a canon proposal`,
    )
  }
  const filed = await stores.fileNote(
    {
      text: renderCanonProposalNote({ questionId: row.number, question: row.question, ruling }),
      new: true,
    },
    row.cwd ? { cwd: row.cwd } : undefined,
  )
  if (!filed.noteRecordId || !filed.noteLabel)
    throw new Error(`${PLATFORM_SLUG} note new did not report a note UUID and label`)
  return { filed_ref: null, filed_record_id: filed.noteRecordId, filed_label: filed.noteLabel }
}

type FilingReference = {
  filed_ref: string | null
  filed_record_id: string | null
  filed_label: string | null
}

const filingResult = (
  row: QuestionRow,
  filedAs: FiledRulingKind,
  reference: FilingReference,
  filedAt: string,
) => ({
  question_id: row.number,
  question_record_id: row.record_id,
  filed_as: filedAs,
  filed_ref: reference.filed_ref,
  filed_record_id: reference.filed_record_id,
  filed_label: reference.filed_label,
  filed_at: filedAt,
})

function filingDisplay(row: FilingReference): string {
  if (row.filed_label)
    return row.filed_record_id ? `${row.filed_label} (${row.filed_record_id})` : row.filed_label
  return row.filed_ref ?? 'unknown filing'
}

async function recordFiling(
  row: QuestionRow,
  requested: FiledRulingKind,
  reference: FilingReference,
  at: string,
  adoptionReason: string | null,
) {
  if (row.filed_as) {
    throw new Error(
      `question ${row.number} is already filed as ${row.filed_as} at ${filingDisplay(row)}; ` +
        `inspect that filing rather than filing again`,
    )
  }
  const mutation = await mutateQuestion(db(), {
    id: row.record_id,
    intent: 'file',
    at,
    actorSession: sessionId(),
    reason: joinMutationReason(`as ${requested}`, adoptionReason),
    expectedRevision: Number((row as unknown as { revision: number }).revision),
    changes: {
      filedAs: requested,
      filedRef: reference.filed_ref,
      filedRecordId: reference.filed_record_id,
      filedLabel: reference.filed_label,
      filedAt: at,
    },
  })
  requireQuestionMutationApplied(mutation, row as unknown as Record<string, unknown>)
}

export async function fileRuling(input: FileRulingInput, stores: RulingFileStores) {
  requireSelfDeclaredAllowed(input.fromOperator)
  writableDb()
  const row = await loadQuestion(input.questionId)
  const requested = requestedKind(input.as)
  if (requested === 'doc' && (input.scope ?? 'project') !== 'canon') filingScope(input.scope)
  const actor = sessionId()
  let authority: RootAuthority | null =
    row.run_record_id === null ? null : runMutationActor(row.run_record_id)
  const workflowActivity = Date.parse(row.workflow_updated_at ?? new Date().toISOString())
  const questionAuthority = authority ?? {
    runId: '',
    rootId: '',
    owner: row.workflow_owner,
    actor,
    ownerLastSeenAt: null,
    chainLastActivityAt: workflowActivity,
    coordinatorRun: false,
    now: Date.now(),
    windowMs: RUN_MUTATION_WINDOW_MS,
    ownerProcess: 'unknown' as const,
    ownerProcesses: [],
  }
  let adoptionReason: string | null = null
  if (row.run_record_id === null)
    adoptionReason = authorizeWorkflowQuestionMutation({
      owner: row.workflow_owner,
      actor,
      fromOperator: input.fromOperator,
      subject: rulingOwnerLabel(row),
      action: 'file',
      chainLastActivityAt: workflowActivity,
    })
  const decision = decideFiling(row, questionAuthority, input, requested)
  const denied = filingRefusal(row, questionAuthority, decision)
  if (denied) throw new Error(denied)
  if (decision.kind === 'allow' && decision.operator && input.channel === 'ui' && authority)
    authority = { ...authority, actor: 'operator:ui' }
  const ruling = effectiveRuling({
    answer: row.answer,
    overturnedAt: row.overturned_at,
    replacement: row.replacement,
  })
  if (!ruling) {
    throw new Error(
      `question ${row.number} has no effective ruling to file; ` +
        `record its ruling first with ${questionRulingRemedy(row)}`,
    )
  }
  const at = nowIso()
  const body = renderRulingFileText({
    question: row.question,
    ruling,
    basis: row.replacement === null ? row.answer_basis : null,
    ...answererAttribution(row),
    runId: row.run_record_id,
    runRecordId: row.run_record_id,
    workflow:
      row.workflow_cursor_record_id === null
        ? null
        : {
            slug: row.workflow_slug!,
            mode: row.mode_slug!,
            cursorId: row.workflow_cursor_number!,
          },
    taskKey: row.launch_key,
    date: at,
    questionId: row.number,
    questionRecordId: row.record_id,
  })
  const reference =
    requested === 'canon-proposal'
      ? await writeCanonProposal(row, ruling, stores)
      : await writeDocFiling(input, row, body, stores)
  writeTransaction(() => {
    if (row.run_record_id !== null) authority = adoptRunMutation(authority!, 'file')
  })
  await recordFiling(row, requested, reference, at, adoptionReason)
  writeTransaction(() => {
    if (row.run_record_id !== null) auditRunMutation(authority!, 'file', `as ${requested}`)
  })
  return filingResult(row, requested, reference, at)
}
