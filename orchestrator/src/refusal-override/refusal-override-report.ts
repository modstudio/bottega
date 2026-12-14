// concern: refusal-override-report
/** Counts recorded overrides by refusal code, actor and disposition. Must not write. */
import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'

type RefusalOverrideCount = {
  code: string
  actor: 'user' | 'agent'
  disposition: string
  count: number
}

export type RefusalOverrideWindow = { duration: string; since: string; until: string }

export type RefusalOverrideReport = {
  total: number
  counts: RefusalOverrideCount[]
  window?: RefusalOverrideWindow
}

const DURATION_UNIT_MS = { h: 3_600_000, d: 86_400_000 } as const

/** Answers: what window does `--since <duration>` name at this instant? The clock arrives as a value. */
export function refusalOverrideWindow(
  duration: string,
  nowMs: number,
): { window: RefusalOverrideWindow } | { refusal: string } {
  const match = /^([1-9][0-9]*)([dh])$/.exec(duration.trim())
  if (!match)
    return {
      refusal: `--since ${JSON.stringify(duration)} is not a duration; use a whole number of days or hours such as 7d or 24h, as in \`${PLATFORM_SLUG} override report --since 7d\``,
    }
  const since = nowMs - Number(match[1]) * DURATION_UNIT_MS[match[2] as 'd' | 'h']
  return {
    window: {
      duration: duration.trim(),
      since: new Date(since).toISOString(),
      until: new Date(nowMs).toISOString(),
    },
  }
}

/** Answers: how many times was each refusal passed, by which actor (user or agent) and judgment? */
export function refusalOverrideReport(
  database: Database,
  window?: RefusalOverrideWindow,
): RefusalOverrideReport {
  const counts = database
    .query<RefusalOverrideCount, [string, string]>(
      // The stored type 'user' is a pass the user proved by a ruling; every other type is an agent's.
      `SELECT code,CASE type WHEN 'user' THEN 'user' ELSE 'agent' END AS actor,disposition,COUNT(*) AS count FROM refusal_override WHERE at>=? AND at<=?
       GROUP BY code,actor,disposition ORDER BY count DESC,code,actor,disposition`,
    )
    .all(window?.since ?? '', window?.until ?? '\uffff')
  return {
    total: counts.reduce((sum, row) => sum + row.count, 0),
    counts,
    ...(window ? { window } : {}),
  }
}

export function renderRefusalOverrideReport(report: RefusalOverrideReport): string {
  const within = report.window ? ` since ${report.window.since}` : ''
  if (report.counts.length === 0) return `no refusal has been overridden${within}`
  const rows = report.counts.map(
    (row) => `${String(row.count).padStart(6)}  ${row.code}  ${row.actor}  ${row.disposition}`,
  )
  return [`${report.total} override(s)${within}`, ' count  code  actor  disposition', ...rows].join(
    '\n',
  )
}
