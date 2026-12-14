// concern: refusal-override-report
/** Counts recorded overrides by refusal code, actor and disposition. Must not write. */
import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { WRONG_REFUSAL_OVERRIDE_DISPOSITIONS } from './refusal-override-vocabulary.ts'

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

/** Answers: what window does `--since <duration>` name at this instant? The clock and the parsed length arrive as values. */
export function refusalOverrideWindow(
  duration: string,
  durationMs: number,
  nowMs: number,
): { window: RefusalOverrideWindow } | { refusal: string } {
  const since = new Date(nowMs - durationMs)
  if (Number.isNaN(since.getTime()))
    return {
      refusal: `--since ${JSON.stringify(duration)} reaches back past the earliest date a window can name; use a shorter duration such as 7d, 24h or 30m, as in \`${PLATFORM_SLUG} override report --since 7d\``,
    }
  return {
    window: {
      duration: duration.trim(),
      since: since.toISOString(),
      until: new Date(nowMs).toISOString(),
    },
  }
}

/** Answers: how many times was each refusal passed, by which actor (user or agent) and judgment? `wrongOnly` keeps only passes judged false-positive or disproportionate. */
export function refusalOverrideReport(
  database: Database,
  window?: RefusalOverrideWindow,
  options: { wrongOnly?: boolean } = {},
): RefusalOverrideReport {
  const counts = database
    .query<RefusalOverrideCount, [string, string]>(
      // The stored type 'user' is a pass the user proved by a ruling; every other type is an agent's.
      `SELECT code,CASE type WHEN 'user' THEN 'user' ELSE 'agent' END AS actor,disposition,COUNT(*) AS count FROM refusal_override WHERE at>=? AND at<=?${options.wrongOnly ? ` AND disposition IN (${WRONG_REFUSAL_OVERRIDE_DISPOSITIONS.map((disposition) => `'${disposition}'`).join(',')})` : ''}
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
