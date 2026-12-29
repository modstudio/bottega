// concern: session brief
/** Finds live architect sessions and writes one externally generated resume brief. */

import type { Database } from 'bun:sqlite'
import { readFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  type StoredContextItem,
  survivesBulkRemoval,
} from '../../../shared/context-item-vocabulary.ts'
import { readMachineValue } from '../../../shared/machine-config.ts'
import { collectWaitForRuns, utf8Tail } from '../collect/collect.ts'
import { TRUNCATED_TRANSCRIPT_BYTES } from '../collect/result-output.ts'
import { db, nowIso } from '../database/db.ts'
import { readTaskText } from '../dispatch/task-key-lookup.ts'
import { dropContextItemsForSessionBrief } from '../doc/context-service.ts'
import { readOpenResumeAtAddress } from '../doc/doc-resume-list.ts'
import { setDoc } from '../doc/docs.ts'
import { reapHarnessSessions } from '../harness-session/harness-session.ts'
import type { ObservedHarnessSessionPublication } from '../harness-session/harness-session-decision.ts'
import { transcriptSourcesBySession } from '../metric/transcript-reader.ts'
import { projectByName } from '../project/project-read.ts'
import { orchestratorProseGate } from '../prose-service.ts'
import { explicitCommandSpace } from '../record/record-command-space.ts'
import { detach } from '../run/run-dispatch.ts'
import { confirmRunProcessTermination, planRecordedRunTermination } from '../run/run-process.ts'
import { stopRun } from '../run/run-stop.ts'
import { terminalSharedGitConfigForRecordedRun } from '../run/shared-git-config-run.ts'
import { contextReviewSnapshot } from '../session/context-review.ts'
import { decideContextReview } from '../session/context-review-decision.ts'
import { redactWorkflowTextAttachmentTokens } from '../workflow/workflow-text.ts'

export type SessionBriefPresence = {
  session: string
  project: string | null
  cwd: string | null
  currentTask: string | null
}

export type OpenSession = {
  session: string
  harness: string
  pid: number
  presence: SessionBriefPresence | null
}

/**
 * A live machine-local harness publication is the sole open-session authority.
 * Presence enriches it but cannot open a session, and a transcript alone means closed.
 * Publication currently covers Claude Code only; widening that registry is separate work.
 */
export function openSessionsFromFacts(
  publications: readonly ObservedHarnessSessionPublication[],
  presences: readonly SessionBriefPresence[],
): OpenSession[] {
  const presenceBySession = new Map(presences.map((row) => [row.session, row]))
  const sessions = new Map<string, OpenSession>()
  for (const publication of publications) {
    if (publication.observedIdentity !== 'live' || sessions.has(publication.session)) continue
    sessions.set(publication.session, {
      session: publication.session,
      harness: publication.harness,
      pid: publication.identity.pid,
      presence: presenceBySession.get(publication.session) ?? null,
    })
  }
  return [...sessions.values()].sort((left, right) => left.session.localeCompare(right.session))
}

export function listOpenSessions(
  database: Database = db(),
  options: { dryRun?: boolean } = {},
): OpenSession[] {
  const presences = database
    .query<SessionBriefPresence, [string]>(
      `SELECT session_id AS session,project,cwd,current_task_key AS currentTask
       FROM presence WHERE machine=? AND role='architect'`,
    )
    .all(hostname())
  return openSessionsFromFacts(reapHarnessSessions(options).publications, presences)
}

async function stopSessionBriefRun(runId: string): Promise<void> {
  await stopRun(
    runId,
    {
      force: false,
      auditReason: 'session brief deadline elapsed',
      presentation: {
        log: () => {},
        error: () => {},
        setExitCode: () => {},
        keptBranchLine: () => '',
      },
    },
    {
      lifecycleCheckpoint: () => {},
      planRunProcessTermination: planRecordedRunTermination,
      terminateRunProcesses: confirmRunProcessTermination,
      checkSharedGitConfig: terminalSharedGitConfigForRecordedRun,
    },
  )
}

function abortedSessionBriefError(sessionId: string, runId?: string): Error {
  const run = runId ? ` agent run ${runId}` : ''
  return new Error(
    `resume brief${run} for session ${sessionId} was stopped before completion\nremedy: retry ${PLATFORM_SLUG} session brief ${sessionId} when the machine is staying awake`,
  )
}

async function collectSessionBriefRun(input: {
  database: Database
  runId: string
  sessionId: string
  signal?: AbortSignal
  collect: typeof collectWaitForRuns
  stop: (runId: string) => Promise<void>
}) {
  if (!input.signal) return input.collect(input.database, [input.runId])
  if (input.signal.aborted) {
    await input.stop(input.runId)
    throw abortedSessionBriefError(input.sessionId, input.runId)
  }
  let abort: (() => void) | undefined
  const stopped = new Promise<never>((_resolve, reject) => {
    abort = () => {
      void input.stop(input.runId).then(
        () => reject(abortedSessionBriefError(input.sessionId, input.runId)),
        (error) =>
          reject(
            new Error(
              `resume brief agent run ${input.runId} for session ${input.sessionId} could not be stopped: ${error instanceof Error ? error.message : String(error)}\nremedy: inspect it with ${PLATFORM_SLUG} run result ${input.runId}, stop it with ${PLATFORM_SLUG} run stop ${input.runId}, then retry ${PLATFORM_SLUG} session brief ${input.sessionId}`,
              { cause: error },
            ),
          ),
      )
    }
    input.signal!.addEventListener('abort', abort, { once: true })
  })
  try {
    return await Promise.race([input.collect(input.database, [input.runId]), stopped])
  } finally {
    if (abort) input.signal.removeEventListener('abort', abort)
  }
}

export type SessionBriefInputs = {
  session: OpenSession
  cursors: Array<{
    project: string
    task: string | null
    workflow: string
    step: number
    stepSlug: string
    state: string
    awaitedQuestion: string | null
    updatedAt?: string
  }>
  context: Array<Pick<StoredContextItem, 'holder' | 'id' | 'kind' | 'body' | 'source'>>
  cleared: Array<
    Pick<StoredContextItem, 'holder' | 'id' | 'kind' | 'body' | 'source' | 'revision'> & {
      recordId?: string
      reason: string
    }
  >
  transcriptPath: string | null
  transcriptExcerpt: string | null
}

function storedItems(snapshot: Awaited<ReturnType<typeof contextReviewSnapshot>>) {
  return snapshot.brief.holders.flatMap((holder) => holder.items as StoredContextItem[])
}

export async function gatherSessionBriefInputs(
  session: OpenSession,
  database: Database = db(),
): Promise<SessionBriefInputs> {
  const snapshot = await contextReviewSnapshot(session.session, { database })
  const decision = decideContextReview(snapshot.facts)
  const byAddress = new Map(
    storedItems(snapshot).map((item) => [`${item.holder}\0${item.id}`, item] as const),
  )
  const stale = decision.items.filter((item) => item.flagged)
  const cleared = stale.map((item) => {
    const stored = byAddress.get(`${item.holder}\0${item.id}`)
    if (!stored) throw new Error(`stale context item ${item.holder}/${item.id} disappeared`)
    return { ...stored, reason: item.reason! }
  })
  const root = readMachineValue('hub.transcript_root')
  const sources = root
    ? ((await transcriptSourcesBySession(root, [session.session])).get(session.session) ?? [])
    : []
  const transcript = sources.toSorted(
    (left, right) => right.modifiedAt.getTime() - left.modifiedAt.getTime(),
  )[0]
  const freshKeys = new Set(
    decision.items.filter((item) => !item.flagged).map((item) => `${item.holder}\0${item.id}`),
  )
  return {
    session,
    cursors: snapshot.cursors.map((cursor) => ({
      project: cursor.project,
      task: cursor.workflow_key || null,
      workflow: cursor.workflow_slug,
      step: cursor.ordinal + 1,
      stepSlug: cursor.step_slug,
      state: cursor.state,
      awaitedQuestion: cursor.question ?? null,
      updatedAt: cursor.updated_at,
    })),
    context: storedItems(snapshot)
      .filter((item) => freshKeys.has(`${item.holder}\0${item.id}`))
      .map(({ holder, id, kind, body, source }) => ({ holder, id, kind, body, source })),
    cleared: cleared.map(({ holder, id, kind, body, source, revision, reason }) => ({
      holder,
      id,
      kind,
      body,
      source,
      revision,
      reason,
    })),
    transcriptPath: transcript?.file ?? null,
    transcriptExcerpt: transcript
      ? utf8Tail(readFileSync(transcript.file, 'utf8'), TRUNCATED_TRANSCRIPT_BYTES)
      : null,
  }
}

const OMITTED_ATTACHMENT_REFERENCE = '[attachment reference omitted]'

function briefPrompt(input: SessionBriefInputs): string {
  const prompt = `Write the compact markdown body of a resume brief for architect session ${input.session.session}.
Use only the supplied open workflow cursors, fresh context items, and transcript excerpt as current facts. Cleared stale items are historical: list them as cleared (a ruling among them stays stored: list it as kept), but state no fact from them. Name the current task and workflow step, every other open cursor, awaited rulings, and an explicit line beginning "NEXT ACTION:". If no next action is recoverable, write exactly "NEXT ACTION: none recorded, read the transcript at ${input.transcriptPath ?? '<no transcript recorded>'}". Do not emit YAML frontmatter or a scratch path.

OPEN CURSORS
${JSON.stringify(input.cursors)}

FRESH CONTEXT
${JSON.stringify(input.context)}

CLEARED STALE CONTEXT
${JSON.stringify(input.cleared.map(({ holder, id, kind, source, reason }) => ({ holder, id, kind, source, reason })))}

TRANSCRIPT PATH
${input.transcriptPath ?? 'none recorded'}

BOUNDED TRANSCRIPT EXCERPT
${input.transcriptExcerpt ?? 'none recorded'}`
  return redactWorkflowTextAttachmentTokens(prompt, OMITTED_ATTACHMENT_REFERENCE)
}

function summaryText(output: string): string {
  const trimmed = output.trim()
  try {
    const parsed = JSON.parse(trimmed) as { answer?: unknown }
    if (typeof parsed.answer === 'string') return parsed.answer.trim()
  } catch {}
  return trimmed
}

type SessionBriefAddress = {
  project: string
  task: string
  cwd: string
}

async function sessionBriefSpace(projectName: string, database: Database, requested?: string) {
  if (requested === undefined) return
  return explicitCommandSpace(() => {
    const project = projectByName(projectName, database)
    if (!project)
      throw new Error(
        `brief project ${projectName} is not registered; retry without --space or register the project`,
      )
    return project
  }, requested)
}

function sessionBriefAddress(
  sessionId: string,
  session: OpenSession,
  inputs: SessionBriefInputs,
  database: Database,
): SessionBriefAddress {
  const presence = session.presence
  if (presence?.project && presence.currentTask && presence.cwd)
    return { project: presence.project, task: presence.currentTask, cwd: presence.cwd }

  const cursor = inputs.cursors
    .filter((candidate) => candidate.task)
    .toSorted((left, right) => (right.updatedAt ?? '').localeCompare(left.updatedAt ?? ''))[0]
  if (!cursor)
    throw new Error(
      `session ${sessionId} has incomplete presence and no open workflow cursor with a task key\nremedy: compose a keyed workflow with ${PLATFORM_SLUG} workflow compose <workflow> --key <KEY>, then retry ${PLATFORM_SLUG} session brief ${sessionId}`,
    )

  const project = cursor.project
  const task = cursor.task!
  const cwd = projectByName(project, database)?.path
  if (!cwd)
    throw new Error(
      `session ${sessionId} brief project ${project} has no registered main checkout\nremedy: register it with ${PLATFORM_SLUG} project add <checkout> --name ${project}, then retry ${PLATFORM_SLUG} session brief ${sessionId}`,
    )
  return { project, task, cwd }
}

function resumeBody(
  input: SessionBriefInputs,
  address: SessionBriefAddress,
  summary: string,
  written: string,
): string {
  const cleared = input.cleared.length
    ? `\n\nStale context excluded from this brief:\n${input.cleared.map((item) => `- ${item.holder}/${item.id}: ${item.reason}${survivesBulkRemoval(item) ? ' (ruling kept in the store)' : ''}`).join('\n')}`
    : ''
  return `---
status: open
task: ${address.task}
project: ${address.project}
written: ${written}
written_without_session: true
---

${summary}${cleared}
`
}

function staleContextAddresses(input: SessionBriefInputs): string {
  return input.cleared
    .filter((item) => !survivesBulkRemoval(item))
    .map(({ holder, id }) => `${holder}/${id}`)
    .join(', ')
}

async function assertBriefMayBeReplaced(input: {
  project: string
  slug: string
  sessionId: string
  read: typeof readOpenResumeAtAddress
  space?: Awaited<ReturnType<typeof sessionBriefSpace>>
}): Promise<void> {
  const existing = input.space
    ? await input.read(input.project, input.slug, input.space)
    : await input.read(input.project, input.slug)
  if (!existing || existing.writtenWithoutSession) return
  throw new Error(
    `resume brief ${input.project}/${input.slug} is already open and was not written without the session\nremedy: consume it with ${PLATFORM_SLUG} doc consume ${input.slug} --scope resume --subject ${input.project}, then retry ${PLATFORM_SLUG} session brief ${input.sessionId}`,
  )
}

async function dropStaleContextAfterBrief(input: {
  sessionId: string
  project: string
  slug: string
  inputs: SessionBriefInputs
  drop: typeof dropContextItemsForSessionBrief
  spaceId?: string
}): Promise<void> {
  if (!input.inputs.cleared.length) return
  try {
    await input.drop({
      session: input.sessionId,
      items: input.inputs.cleared.map(({ holder, id, revision, recordId }) => ({
        holder,
        id,
        revision,
        ...(input.spaceId ? { recordId } : {}),
      })),
      ...(input.spaceId ? { spaceId: input.spaceId } : {}),
    })
  } catch (error) {
    throw new Error(
      `resume brief ${input.project}/${input.slug} was stored, but stale context could not be cleared: ${error instanceof Error ? error.message : String(error)}\nremedy: clear ${staleContextAddresses(input.inputs)} with ${PLATFORM_SLUG} agent context drop, then keep the stored brief or retry ${PLATFORM_SLUG} session brief ${input.sessionId}`,
      { cause: error },
    )
  }
}

async function autoBriefTitle(
  address: { project: string; task: string },
  database: Database,
  read: typeof readTaskText,
) {
  const prefix = `Auto brief ${address.task}`
  try {
    const project = projectByName(address.project, database)
    if (!project) return prefix
    const text = await read(project, address.task)
    if (!text.available || !text.title) return prefix
    const topic = text.title.split(/\r?\n/)[0]!.replace(/\s+/g, ' ').trim().slice(0, 120).trim()
    if (!topic) return prefix
    const candidate = `${prefix}: ${topic}`
    const gate = await orchestratorProseGate([{ field: 'title', text: candidate, prior: null }])
    return gate.refusal === null ? candidate : prefix
  } catch {
    return prefix
  }
}

export async function writeSessionBrief(
  sessionId: string,
  dependencies: {
    database?: Database
    dispatch?: typeof detach
    collect?: typeof collectWaitForRuns
    drop?: typeof dropContextItemsForSessionBrief
    gather?: typeof gatherSessionBriefInputs
    open?: typeof listOpenSessions
    read?: typeof readOpenResumeAtAddress
    write?: typeof setDoc
    readTitle?: typeof readTaskText
    now?: () => string
    signal?: AbortSignal
    stop?: (runId: string) => Promise<void>
    space?: string
  } = {},
) {
  if (dependencies.signal?.aborted) throw abortedSessionBriefError(sessionId)
  const database = dependencies.database ?? db()
  const session = (dependencies.open ?? listOpenSessions)(database, {
    dryRun: dependencies.space !== undefined,
  }).find((candidate) => candidate.session === sessionId)
  if (!session)
    throw new Error(
      `session ${sessionId} is not an open published harness session\nremedy: run ${PLATFORM_SLUG} session start from that live session, then retry ${PLATFORM_SLUG} session brief ${sessionId}`,
    )
  const inputs = await (dependencies.gather ?? gatherSessionBriefInputs)(session, database)
  const address = sessionBriefAddress(sessionId, session, inputs, database)
  const space = await sessionBriefSpace(address.project, database, dependencies.space)
  if (!inputs.cursors.length && !inputs.context.length && !inputs.transcriptPath)
    throw new Error(
      `session ${sessionId} has no workflow cursor, context item, or transcript to brief\nremedy: record work with ${PLATFORM_SLUG} workflow compose or ${PLATFORM_SLUG} agent context set, then retry ${PLATFORM_SLUG} session brief ${sessionId}`,
    )
  const slug = `auto-${address.task.toLowerCase()}`
  await assertBriefMayBeReplaced({
    project: address.project,
    slug,
    sessionId,
    read: dependencies.read ?? readOpenResumeAtAddress,
    space,
  })
  const runId = await (dependencies.dispatch ?? detach)('brief', briefPrompt(inputs), {
    cwd: address.cwd,
    label: `resume brief for session ${sessionId}`,
  })
  const collected = await collectSessionBriefRun({
    database,
    runId,
    sessionId,
    signal: dependencies.signal,
    collect: dependencies.collect ?? collectWaitForRuns,
    stop: dependencies.stop ?? stopSessionBriefRun,
  })
  if (collected.kind === 'timed-out')
    throw new Error(
      `resume brief agent run ${runId} did not finish\nremedy: inspect it with ${PLATFORM_SLUG} run result ${runId}, then retry ${PLATFORM_SLUG} session brief ${sessionId}`,
    )
  const run = collected.runs[0]!
  const summary = summaryText(run.output)
  if (!run.ok || !summary)
    throw new Error(
      `resume brief agent run ${run.finalId} failed: ${run.error ?? run.line}\nremedy: inspect it with ${PLATFORM_SLUG} run result ${run.finalId}, then retry ${PLATFORM_SLUG} session brief ${sessionId}`,
    )
  const written = (dependencies.now ?? nowIso)()
  const title = await autoBriefTitle(address, database, dependencies.readTitle ?? readTaskText)
  const body = resumeBody(inputs, address, summary, written)
  let stored: Awaited<ReturnType<typeof setDoc>>
  try {
    const write = dependencies.write ?? setDoc
    const doc = {
      scope: 'resume',
      subject: address.project,
      slug,
      title,
      body,
      delivery: 'demand',
      reason: `write external resume brief for session ${sessionId}`,
    } satisfies Parameters<typeof setDoc>[0]
    stored = space ? await write(doc, space) : await write(doc)
  } catch (error) {
    throw new Error(
      `resume brief for session ${sessionId} could not be stored: ${error instanceof Error ? error.message : String(error)}\nremedy: correct the reported document error, then retry ${PLATFORM_SLUG} session brief ${sessionId}`,
      { cause: error },
    )
  }
  await dropStaleContextAfterBrief({
    sessionId,
    project: address.project,
    slug,
    inputs,
    drop: dependencies.drop ?? dropContextItemsForSessionBrief,
    spaceId: space?.spaceId,
  })
  return { session: sessionId, runId: run.finalId, brief: stored, inputs }
}
