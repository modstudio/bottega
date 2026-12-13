// concern: refusal-override-report
/** Counts recorded overrides by refusal code, actor and disposition. Must not write. */
import type { Database } from 'bun:sqlite'

type RefusalOverrideCount = {
  code: string
  actor: 'user' | 'agent'
  disposition: string
  count: number
}

export type RefusalOverrideReport = { total: number; counts: RefusalOverrideCount[] }

/** Answers: how many times was each refusal passed, by which actor (user or agent) and judgment? */
export function refusalOverrideReport(database: Database): RefusalOverrideReport {
  const counts = database
    .query<RefusalOverrideCount, []>(
      // The stored type 'user' is a pass the user proved by a ruling; every other type is an agent's.
      `SELECT code,CASE type WHEN 'user' THEN 'user' ELSE 'agent' END AS actor,disposition,COUNT(*) AS count FROM refusal_override
       GROUP BY code,actor,disposition ORDER BY count DESC,code,actor,disposition`,
    )
    .all()
  return { total: counts.reduce((sum, row) => sum + row.count, 0), counts }
}

export function renderRefusalOverrideReport(report: RefusalOverrideReport): string {
  if (report.counts.length === 0) return 'no refusal has been overridden'
  const rows = report.counts.map(
    (row) => `${String(row.count).padStart(6)}  ${row.code}  ${row.actor}  ${row.disposition}`,
  )
  return [`${report.total} override(s)`, ' count  code  actor  disposition', ...rows].join('\n')
}
