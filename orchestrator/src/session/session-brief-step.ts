// concern: bounded session brief step
/** Briefs every open session under one deadline and records sessions left without a brief. */

import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { concernStateDirectory } from '../../../shared/state-directory.ts'
import { listOpenSessions, type OpenSession, writeSessionBrief } from './session-brief.ts'

const SESSION_BRIEF_MISSING_FILE = 'session-brief-missing.json'
const WRITER_SETTLEMENT_GRACE_MS = 40_000

type MissingSessionBrief = { session: string; reason: string }
export type SessionBriefStepResult = {
  briefed: string[]
  missing: MissingSessionBrief[]
  elapsedMs: number
  diagnostic: string | null
}

type SessionBriefOutcome =
  | { session: string; status: 'briefed' }
  | { session: string; status: 'missing'; reason: string }

type SessionBriefWriter = {
  session: string
  promise: Promise<SessionBriefOutcome>
  outcome: () => SessionBriefOutcome | undefined
}

function startSessionBriefWriters(
  sessions: readonly OpenSession[],
  write: (session: OpenSession, signal: AbortSignal) => Promise<unknown>,
  signal: AbortSignal,
): SessionBriefWriter[] {
  return sessions.map((session) => {
    let outcome: SessionBriefOutcome | undefined
    let pending: Promise<unknown>
    try {
      pending = Promise.resolve(write(session, signal))
    } catch (error) {
      pending = Promise.reject(error)
    }
    const promise = pending
      .then<SessionBriefOutcome>(() => ({ session: session.session, status: 'briefed' }))
      .catch<SessionBriefOutcome>((error) => ({
        session: session.session,
        status: 'missing',
        reason: errorText(error),
      }))
      .then((settled) => {
        outcome = settled
        return settled
      })
    return { session: session.session, promise, outcome: () => outcome }
  })
}

function settledWriterOutcomes(
  writers: readonly SessionBriefWriter[],
  retryCommand: string,
): SessionBriefOutcome[] {
  return writers.map((writer) => {
    const outcome = writer.outcome()
    if (outcome) return outcome
    return {
      session: writer.session,
      status: 'missing',
      reason: `session brief writer for session ${writer.session} did not settle within ${WRITER_SETTLEMENT_GRACE_MS}ms after it was aborted\nremedy: inspect and stop its summarize run with ${PLATFORM_SLUG} run list and ${PLATFORM_SLUG} run stop <run>, then retry ${unsettledWriterRetryCommand(retryCommand, writer.session)}`,
    }
  })
}

function unsettledWriterRetryCommand(retryCommand: string, session: string): string {
  return retryCommand === `${PLATFORM_SLUG} machine sleep --if-idle`
    ? `${PLATFORM_SLUG} session brief ${session}`
    : retryCommand
}

function briefStepDeadline(startedAtMs: number, boundMs: number): number {
  return startedAtMs + Math.max(0, boundMs)
}

function sessionBriefStepResult(
  outcomes: readonly SessionBriefOutcome[],
  startedAtMs: number,
  finishedAtMs: number,
  diagnostic: string | null = null,
): SessionBriefStepResult {
  return {
    briefed: outcomes
      .filter((outcome) => outcome.status === 'briefed')
      .map((outcome) => outcome.session),
    missing: outcomes
      .filter(
        (outcome): outcome is Extract<SessionBriefOutcome, { status: 'missing' }> =>
          outcome.status === 'missing',
      )
      .map(({ session, reason }) => ({ session, reason })),
    elapsedMs: Math.max(0, finishedAtMs - startedAtMs),
    diagnostic,
  }
}

function sessionBriefMissingPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(concernStateDirectory('orchestrator', env), SESSION_BRIEF_MISSING_FILE)
}

function writeMissingSessionBriefs(
  missing: readonly MissingSessionBrief[],
  env: NodeJS.ProcessEnv = process.env,
): void {
  const directory = concernStateDirectory('orchestrator', env)
  const path = sessionBriefMissingPath(env)
  const temporary = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  writeFileSync(temporary, `${JSON.stringify(missing)}\n`, { mode: 0o600 })
  renameSync(temporary, path)
  chmodSync(path, 0o600)
}

type SessionBriefStepDependencies = {
  list?: () => OpenSession[]
  write?: (session: OpenSession, signal: AbortSignal) => Promise<unknown>
  now?: () => number
  scheduleDeadline?: (milliseconds: number, elapsed: () => void) => () => void
  writeMissing?: (missing: readonly MissingSessionBrief[]) => void
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function diagnosticWith(previous: string | null, next: string): string {
  return previous ? `${previous}; ${next}` : next
}

function defaultScheduleDeadline(milliseconds: number, elapsed: () => void): () => void {
  const timer = setTimeout(elapsed, milliseconds)
  return () => clearTimeout(timer)
}

export async function briefOpenSessions(
  input: { boundMs: number; retryCommand: string },
  dependencies: SessionBriefStepDependencies = {},
): Promise<SessionBriefStepResult> {
  const now = dependencies.now ?? Date.now
  let diagnostic: string | null = null
  const readNow = () => {
    try {
      return now()
    } catch (error) {
      diagnostic = diagnosticWith(
        diagnostic,
        `session brief clock could not be read: ${errorText(error)}\nremedy: correct the machine clock failure, then retry ${input.retryCommand}`,
      )
      return Date.now()
    }
  }
  const startedAtMs = readNow()
  const writeMissing = dependencies.writeMissing ?? writeMissingSessionBriefs
  let sessions: OpenSession[]
  try {
    sessions = (dependencies.list ?? listOpenSessions)()
  } catch (error) {
    diagnostic = diagnosticWith(
      diagnostic,
      `open sessions could not be listed: ${errorText(error)}\nremedy: correct the reported session registry error, then retry ${input.retryCommand}`,
    )
    try {
      writeMissing([])
    } catch (writeError) {
      diagnostic = diagnosticWith(
        diagnostic,
        `the stale missing-session list could not be cleared: ${errorText(writeError)}\nremedy: correct the orchestrator state directory, then retry ${input.retryCommand}`,
      )
    }
    return sessionBriefStepResult([], startedAtMs, readNow(), diagnostic)
  }

  const controller = new AbortController()
  const writers = startSessionBriefWriters(
    sessions,
    dependencies.write ?? ((candidate, signal) => writeSessionBrief(candidate.session, { signal })),
    controller.signal,
  )
  const outcomes = writers.map((writer) => writer.promise)
  let deadlineElapsed!: () => void
  const deadline = new Promise<void>((resolve) => {
    deadlineElapsed = () => {
      controller.abort()
      resolve()
    }
  })
  let cancelDeadline: () => void = () => {}
  try {
    cancelDeadline = (dependencies.scheduleDeadline ?? defaultScheduleDeadline)(
      Math.max(0, briefStepDeadline(startedAtMs, input.boundMs) - readNow()),
      deadlineElapsed,
    )
    await Promise.race([Promise.all(outcomes), deadline])
  } catch (error) {
    controller.abort()
    diagnostic = `session brief deadline could not be scheduled: ${errorText(error)}\nremedy: correct the machine timer failure, then retry ${input.retryCommand}`
  }
  let cancelSettlementGrace: () => void = () => {}
  if (controller.signal.aborted) {
    let settlementGraceElapsed!: () => void
    const settlementGrace = new Promise<void>((resolve) => {
      settlementGraceElapsed = resolve
    })
    try {
      cancelSettlementGrace = (dependencies.scheduleDeadline ?? defaultScheduleDeadline)(
        WRITER_SETTLEMENT_GRACE_MS,
        settlementGraceElapsed,
      )
      await Promise.race([Promise.all(outcomes), settlementGrace])
    } catch (error) {
      diagnostic = diagnosticWith(
        diagnostic,
        `session brief writer settlement grace could not be scheduled: ${errorText(error)}\nremedy: correct the machine timer failure, then retry ${input.retryCommand}`,
      )
    }
  }
  try {
    cancelDeadline()
    cancelSettlementGrace()
  } catch (error) {
    diagnostic = diagnosticWith(
      diagnostic,
      `session brief deadline could not be cleared: ${errorText(error)}\nremedy: correct the machine timer failure, then retry ${input.retryCommand}`,
    )
  }

  const settled = settledWriterOutcomes(writers, input.retryCommand)
  let result = sessionBriefStepResult(settled, startedAtMs, readNow(), diagnostic)
  try {
    writeMissing(result.missing)
  } catch (error) {
    result = {
      ...result,
      diagnostic: diagnosticWith(
        result.diagnostic,
        `missing session briefs could not be recorded: ${errorText(error)}\nremedy: correct the orchestrator state directory, then retry ${input.retryCommand}`,
      ),
    }
  }
  return result
}
