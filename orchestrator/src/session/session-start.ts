// concern: session start
/** Opens or reuses the calling session's keyless explore workflow. */

import type { Database } from 'bun:sqlite'
import { resolve } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { type Refusal, refusal, renderRefusal } from '../../../shared/refusal.ts'
import { callerIdentityRefusal } from '../caller-classification.ts'
import { callerIdentity, db, sessionId } from '../database/db.ts'
import { publishHarnessSession } from '../harness-session/harness-session.ts'
import { harnessPidPastShells } from '../harness-session/harness-session-decision.ts'
import { projectAt, retiredProjectAt, retiredProjectRefusal } from '../project/projects.ts'
import { processTableSnapshot } from '../resources/process-inventory.ts'
import { openSessionFlowsInRegisteredProjects } from '../workflow/current-flow.ts'
import { exploreFlowMode } from '../workflow/work-phase.ts'
import { projectTrialsFlows } from '../workflow/workflow-compose-flow.ts'
import { composeWorkflowWithCursor } from '../workflow/workflow-cursor.ts'
import { workflowCursorReference } from '../workflow/workflow-cursor-format.ts'
import { resolveWorkflowLiveAutonomy } from '../workflow/workflow-cursor-live-autonomy.ts'
import { markSessionPrompt } from './session-prompt-marker.ts'
import { decideSessionStart } from './session-start-decision.ts'

export type SessionStartResult = {
  cursor: number | null
  line: string
}

type SessionStartDependencies = {
  database?: Database
  cwd?: string
  session?: string | null
  harnessPid?: number
  source?: string
  observeHarnessStartTime?: (pid: number) => string | null
  observeProcessTable?: typeof processTableSnapshot
}

type HarnessPublicationFailure = { condition: string; remedy: string }

const cursorLine = (cursor: number, workflow = 'explore') => `cursor ${cursor} ${workflow}`
const remediedLine = (coded: Refusal) => renderRefusal(coded).replace(/\s+/g, ' ')
const editRemedy = (text: string) => ({ kind: 'edit' as const, text })

const publicationFailureLine = (failure: HarnessPublicationFailure) =>
  remediedLine(
    refusal(
      'session.harness-publication-failed',
      `harness session publication failed: ${failure.condition}`,
      editRemedy(failure.remedy),
    ),
  )

const projectUnregisteredLine = (cwd: string) =>
  remediedLine(
    refusal(
      'session.project-unregistered',
      `no registered project contains ${cwd}`,
      editRemedy(
        `${PLATFORM_SLUG} project add ${cwd}, or start the session in a registered checkout`,
      ),
    ),
  )

const exploreModeMissingLine = (project: string) =>
  remediedLine(
    refusal(
      'session.explore-mode-missing',
      `project ${project} has no explore default mode that opens without arguments in its workflow catalogue`,
      editRemedy(
        `${PLATFORM_SLUG} workflow import a workflow tree that defines explore, then run ${PLATFORM_SLUG} session start again`,
      ),
    ),
  )

function publishHarnessSessionFailure(
  dependencies: SessionStartDependencies,
  session: string | null,
): HarnessPublicationFailure | null {
  if (!session || dependencies.harnessPid === undefined) return null
  try {
    const observed = (dependencies.observeProcessTable ?? processTableSnapshot)()
    const decision = harnessPidPastShells(
      dependencies.harnessPid,
      observed.error ? null : observed.facts,
    )
    if (decision.kind === 'refuse')
      return {
        condition: observed.error ? `${decision.reason}: ${observed.error}` : decision.reason,
        remedy: `${PLATFORM_SLUG} session start --harness-pid ${dependencies.harnessPid}`,
      }
    publishHarnessSession({
      pid: decision.pid,
      session,
      source: dependencies.source ?? 'startup',
      observeStartTime: dependencies.observeHarnessStartTime,
    })
    return null
  } catch (error) {
    return {
      condition: error instanceof Error ? error.message : String(error),
      remedy: 'start a new Claude session or run /clear',
    }
  }
}

export async function startSession(
  dependencies: SessionStartDependencies = {},
): Promise<SessionStartResult> {
  const database = dependencies.database ?? db()
  const session = dependencies.session === undefined ? sessionId(database) : dependencies.session
  const publicationFailure = publishHarnessSessionFailure(dependencies, session)
  const withPublicationFailure = (result: SessionStartResult): SessionStartResult =>
    publicationFailure
      ? {
          ...result,
          line: `${result.line}; ${publicationFailureLine(publicationFailure)}`,
        }
      : result
  return withPublicationFailure(await sessionWorkflow(dependencies, database, session))
}

async function sessionWorkflow(
  dependencies: SessionStartDependencies,
  database: Database,
  session: string | null,
) {
  const cwd = resolve(dependencies.cwd ?? process.cwd())
  const project = projectAt(cwd, database)
  const prompt = dependencies.source === 'user-prompt'
  if (project && session && projectTrialsFlows(project.name, database))
    return trialSessionWorkflow(project.name, session, database, prompt)
  if (prompt) {
    if (session) markSessionPrompt(session)
    return { cursor: null, line: '' }
  }
  return legacySessionWorkflow(cwd, project?.name, session, database)
}

async function trialSessionWorkflow(
  project: string,
  session: string,
  database: Database,
  prompt: boolean,
) {
  const [held] = await openSessionFlowsInRegisteredProjects(
    database,
    session,
    prompt ? undefined : project,
  )
  if (!prompt)
    return held
      ? { cursor: held.number, line: cursorLine(held.number, held.workflow_slug) }
      : { cursor: null, line: 'Session started.' }
  const result = held
    ? { cursor: held.number, line: '' }
    : await openSessionExploreFlow(project, session, database)
  markSessionPrompt(session)
  return result
}

async function legacySessionWorkflow(
  cwd: string,
  project: string | undefined,
  session: string | null,
  database: Database,
): Promise<SessionStartResult> {
  const openCursors = session
    ? await openSessionFlowsInRegisteredProjects(database, session, project)
    : []
  const cursors = openCursors.map((cursor) => ({
    id: cursor.number,
    workflow: cursor.workflow_slug,
    workflowKey: cursor.workflow_key,
    flow: cursor.listed_flow,
  }))
  const decision = decideSessionStart({
    session,
    project: project ?? null,
    openCursors: cursors,
  })
  if (decision.kind === 'refuse-session')
    return {
      cursor: null,
      line: `session start could not establish the current harness session id; ${callerIdentityRefusal(callerIdentity(database), 'start a session')}`,
    }
  if (decision.kind === 'refuse-project') {
    const retired = retiredProjectAt(cwd, database)
    return {
      cursor: null,
      line: retired ? retiredProjectRefusal(retired.name) : projectUnregisteredLine(cwd),
    }
  }
  if (decision.kind === 'reuse')
    return {
      cursor: decision.cursor,
      line: cursorLine(decision.cursor, decision.workflow),
    }
  if (decision.kind === 'none')
    return {
      cursor: null,
      line: `${cursorLine(decision.cursor, decision.workflow)} ${decision.key} is open; session start composed no explore cursor`,
    }

  const context = { session }
  const live = await resolveWorkflowLiveAutonomy(
    { slug: 'explore', project: project!, mode: 'default', args: {}, context },
    database,
  )
  const composed = await composeWorkflowWithCursor(
    'explore',
    project!,
    'default',
    {},
    context,
    database,
    {},
    live,
  )
  if (!composed.cursor)
    return {
      cursor: null,
      line: exploreModeMissingLine(project!),
    }
  return {
    cursor: composed.cursor.id,
    line: cursorLine(composed.cursor.id),
  }
}

/** Open the same explore flow for a first prompt or a read-only dispatch. */
export async function openSessionExploreFlow(
  project: string,
  session: string,
  database: Database,
): Promise<SessionStartResult> {
  const slug = 'work'
  const mode = exploreFlowMode
  const context = { session }
  const live = await resolveWorkflowLiveAutonomy(
    { slug, project, mode, args: {}, context },
    database,
  )
  const { cursor } = await composeWorkflowWithCursor(
    slug,
    project,
    mode,
    {},
    context,
    database,
    {},
    live,
  )
  if (!cursor)
    throw new Error(
      `project ${project} has no usable work explore mode; run ${PLATFORM_SLUG} workflow import, then retry`,
    )
  return {
    cursor: cursor.id,
    line: `Flow ${cursor.id} work. Read its step with ${PLATFORM_SLUG} workflow step work${workflowCursorReference(cursor.id, project).cli}.`,
  }
}

export async function safeStartSession(
  dependencies: SessionStartDependencies = {},
): Promise<SessionStartResult> {
  try {
    return await startSession(dependencies)
  } catch (error) {
    const condition = error instanceof Error ? error.message : String(error)
    return {
      cursor: null,
      line: remediedLine(
        refusal(
          'session.explore-cursor-unestablished',
          `session start could not establish an explore cursor: ${condition}`,
          editRemedy(
            `clear the reported condition and run ${PLATFORM_SLUG} session start${dependencies.source === 'user-prompt' ? ' --source user-prompt' : ''} again`,
          ),
        ),
      ),
    }
  }
}
