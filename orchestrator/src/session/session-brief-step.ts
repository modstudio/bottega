// concern: bounded session brief step
/** Briefs every open session under one deadline and records sessions left without a brief. */

import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { concernStateDirectory } from '../../../shared/state-directory.ts'
import { listOpenSessions, type OpenSession, writeSessionBrief } from './session-brief.ts'

export const SESSION_BRIEF_MISSING_FILE = 'session-brief-missing.json'

export type MissingSessionBrief = { session: string; reason: string }
export type SessionBriefStepResult = {
  briefed: string[]
  missing: MissingSessionBrief[]
  elapsedMs: number
  diagnostic: string | null
}

type SessionBriefOutcome =
  | { session: string; status: 'briefed' }
  | { session: string; status: 'missing'; reason: string }

export function briefStepDeadline(startedAtMs: number, boundMs: number): number {
  return startedAtMs + Math.max(0, boundMs)
}

export function sessionBriefStepResult(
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

export function sessionBriefMissingPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(concernStateDirectory('orchestrator', env), SESSION_BRIEF_MISSING_FILE)
}

export function writeMissingSessionBriefs(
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
  input: { boundMs: number },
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
        `session brief clock could not be read: ${errorText(error)}\nremedy: correct the machine clock failure, then retry ${PLATFORM_SLUG} machine sleep --if-idle`,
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
      `open sessions could not be listed: ${errorText(error)}\nremedy: correct the reported session registry error, then retry ${PLATFORM_SLUG} machine sleep --if-idle`,
    )
    try {
      writeMissing([])
    } catch (writeError) {
      diagnostic = diagnosticWith(
        diagnostic,
        `the stale missing-session list could not be cleared: ${errorText(writeError)}\nremedy: correct the orchestrator state directory, then retry ${PLATFORM_SLUG} machine sleep --if-idle`,
      )
    }
    return sessionBriefStepResult([], startedAtMs, readNow(), diagnostic)
  }

  const controller = new AbortController()
  const deadlineAt = briefStepDeadline(startedAtMs, input.boundMs)
  const outcomes = sessions.map(async (session): Promise<SessionBriefOutcome> => {
    try {
      await (
        dependencies.write ??
        ((candidate, signal) => writeSessionBrief(candidate.session, { signal }))
      )(session, controller.signal)
      return { session: session.session, status: 'briefed' }
    } catch (error) {
      return { session: session.session, status: 'missing', reason: errorText(error) }
    }
  })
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
      Math.max(0, deadlineAt - readNow()),
      deadlineElapsed,
    )
    await Promise.race([Promise.all(outcomes), deadline])
  } catch (error) {
    controller.abort()
    diagnostic = `session brief deadline could not be scheduled: ${errorText(error)}\nremedy: correct the machine timer failure, then retry ${PLATFORM_SLUG} machine sleep --if-idle`
  }
  if (controller.signal.aborted) await Promise.all(outcomes)
  try {
    cancelDeadline()
  } catch (error) {
    diagnostic = diagnosticWith(
      diagnostic,
      `session brief deadline could not be cleared: ${errorText(error)}\nremedy: correct the machine timer failure, then retry ${PLATFORM_SLUG} machine sleep --if-idle`,
    )
  }

  const settled = await Promise.all(outcomes)
  let result = sessionBriefStepResult(settled, startedAtMs, readNow(), diagnostic)
  try {
    writeMissing(result.missing)
  } catch (error) {
    result = {
      ...result,
      diagnostic: diagnosticWith(
        result.diagnostic,
        `missing session briefs could not be recorded: ${errorText(error)}\nremedy: correct the orchestrator state directory, then retry ${PLATFORM_SLUG} machine sleep --if-idle`,
      ),
    }
  }
  return result
}
