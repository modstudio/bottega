// concern: keyed run cursor admission adapter
/** Gathers process and storage facts for keyed-turn admission and records its override. */

import { classifyCaller, resolveCallerIdentity } from '../caller-classification.ts'
import { db } from '../database/db.ts'
import { recordRunWarning } from '../events.ts'
import { JOBS } from '../jobs/jobs.ts'
import { projectByRecordId } from '../project/project-read.ts'
import { hasRefusalOverride } from '../refusal-override/refusal-override.ts'
import { overrideRequestFacts, passRefusal } from '../refusal-override/refusal-override-pass.ts'
import { inheritedRunFacts } from '../run/run-claim-inheritance.ts'
import { rootRunRecordId } from '../run/run-root-record.ts'
import { openSessionExploreFlow } from '../session/session-start.ts'
import { openSessionFlowsInMemberSpaces } from '../workflow/current-flow.ts'
import { projectTrialsFlows } from '../workflow/workflow-compose-flow.ts'
import {
  checkKeyedRunCursorAdmission,
  type KeyedRunTurn,
  type UnboundPassSubject,
  unboundPassSubject,
  unboundPassWarning,
} from './keyed-run-cursor-admission.ts'

const UNBOUND_RUN = 'dispatch.unbound-run'

/** Passes one unbound refusal through the override entry; the run warning when it passed, else null. */
export function passUnboundRun(subject: UnboundPassSubject): string | null {
  if (!passRefusal(UNBOUND_RUN, subject)) return null
  const facts = overrideRequestFacts(UNBOUND_RUN)
  return facts ? unboundPassWarning(facts) : null
}

/** Asks whether this session already passed the refusal for this task or project, at an earlier turn. */
function carriedUnboundPass(subject: UnboundPassSubject, session: string | null): boolean {
  return (
    session !== null &&
    hasRefusalOverride(db(), {
      code: UNBOUND_RUN,
      subjectKind: subject.kind,
      subjectId: subject.id,
      sessionId: session,
    })
  )
}

async function readHeldCursors(session: string) {
  return (await openSessionFlowsInMemberSpaces(db(), session)).map((cursor) => ({
    recordId: cursor.record_id,
    number: cursor.number,
    project: cursor.project,
    workflowSlug: cursor.workflow_slug,
    workflowKey: cursor.workflow_key,
    stepSlug: cursor.step_slug,
    updatedAt: cursor.updated_at,
  }))
}

/** Read the calling harness identity and its open keyed workflow cursors. */
export function harnessCursorAdapter() {
  const caller = classifyCaller(process.env)
  const identity = caller.kind === 'harness' ? resolveCallerIdentity(caller, null) : null
  return {
    harnessSession: identity?.kind === 'identity' ? identity.session : null,
    passUnbound: passUnboundRun,
    readOpenCursors: readHeldCursors,
    flowsOn: (project: string) => projectTrialsFlows(project, db()),
    openExplore: async (project: string, session: string) => {
      await openSessionExploreFlow(project, session, db())
      return readHeldCursors(session)
    },
  }
}

type AdmitKeyedTurnInput = {
  runId: string
  turn: Exclude<KeyedRunTurn, 'start'>
  cursor?: number
}

/** Admit one later turn using its chain root's key, project, cursor binding and carried pass. */
export async function admitKeyedTurn(input: AdmitKeyedTurnInput): Promise<{
  warning: string | null
  binding: { cursorRecordId: string; stepSlug: string } | undefined
  project?: string
}> {
  const rootId = rootRunRecordId(input.runId)
  const facts = inheritedRunFacts(rootId)
  const project = facts.project_record_id ? projectByRecordId(facts.project_record_id) : null
  const adapter = harnessCursorAdapter()
  const key = facts.launch_key ?? undefined
  const decision = await checkKeyedRunCursorAdmission(
    {
      turn: input.turn,
      key,
      project: project?.name ?? null,
      flowsOn: project ? adapter.flowsOn(project.name) : false,
      bindingPresent: facts.cursor_record_id !== null,
      writesRepo: JOBS[facts.job]?.needs.writesRepo === true,
      rootCursorRecordId: facts.cursor_record_id,
      harnessSession: adapter.harnessSession,
      cursor: input.turn === 'answer' ? undefined : input.cursor,
      carriedPass: carriedUnboundPass(
        unboundPassSubject({ key, project: project?.name ?? null }),
        adapter.harnessSession,
      ),
    },
    adapter.readOpenCursors,
    adapter.passUnbound,
  )
  if (decision.kind === 'refuse') throw new Error(decision.message)
  return {
    warning: decision.kind === 'allow-with-override' ? decision.warning : null,
    binding: decision.kind === 'allow' ? decision.binding : undefined,
    ...(decision.kind === 'allow' && decision.binding && project ? { project: project.name } : {}),
  }
}

/** Record an admission override on the run whose turn it admitted. */
export function recordKeyedTurnOverride(runId: string, warning: string | null): void {
  if (warning) recordRunWarning(runId, warning)
}
