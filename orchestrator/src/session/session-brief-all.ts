// concern: user-present session briefing
/** Refuses active runs, then briefs every open session through the bounded sleep service. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { readMachineValue } from '../../../shared/machine-config.ts'
import { db } from '../database/db.ts'
import { requireValidBriefMinutes } from '../machine-sleep/machine-sleep-config.ts'
import { runningLiveRunIds } from '../run/run-liveness.ts'
import { briefOpenSessions } from './session-brief-step.ts'

export type SessionBriefAllReport = {
  lines: string[]
  exitCode: 0 | 1
}

type SessionBriefAllDependencies = {
  runningRunIds: () => ReadonlySet<string>
  readBriefMinutes: () => number
  brief: typeof briefOpenSessions
}

const defaultDependencies: SessionBriefAllDependencies = {
  runningRunIds: () => runningLiveRunIds(db()),
  readBriefMinutes: () => Number(readMachineValue('machine.sleep.brief_minutes')),
  brief: briefOpenSessions,
}

function singleLine(value: string): string {
  return value.replace(/\s*\n\s*/g, '; ')
}

export async function briefAllOpenSessions(
  dependencies: SessionBriefAllDependencies = defaultDependencies,
): Promise<SessionBriefAllReport> {
  const running = [...dependencies.runningRunIds()].sort()
  if (running.length) {
    throw new Error(
      `cannot brief all open sessions while runs are running: ${running.join(', ')}\nremedy: announce with ${PLATFORM_SLUG} board post, wait for the runs or stop one with ${PLATFORM_SLUG} run stop <run>, then retry ${PLATFORM_SLUG} session brief --all`,
    )
  }

  const briefMinutes = dependencies.readBriefMinutes()
  requireValidBriefMinutes(briefMinutes)
  const result = await dependencies.brief({
    boundMs: briefMinutes * 60_000,
    retryCommand: `${PLATFORM_SLUG} session brief --all`,
  })
  const lines = [
    ...result.briefed.map((session) => `session ${session}: briefed`),
    ...result.missing.map(
      ({ session, reason }) => `session ${session}: missing: ${singleLine(reason)}`,
    ),
  ]
  if (!lines.length && !result.diagnostic) lines.push('no open sessions to brief')
  if (result.diagnostic) lines.push(`session brief diagnostic: ${singleLine(result.diagnostic)}`)
  lines.push(`session brief step: ${result.elapsedMs}ms elapsed`)
  return {
    lines,
    exitCode: result.missing.length || result.diagnostic ? 1 : 0,
  }
}
