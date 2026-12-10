// concern: refusal-override-report
/** Counts recorded overrides by refusal code, type and disposition. Must not write. */
import type { Database } from 'bun:sqlite'

type RefusalOverrideCount = {
  code: string
  type: string
  disposition: string
  count: number
}

export type RefusalOverrideReport = { total: number; counts: RefusalOverrideCount[] }

/** Answers: how many times was each refusal passed, by whom-class and judgment? */
export function refusalOverrideReport(database: Database): RefusalOverrideReport {
  const counts = database
    .query<RefusalOverrideCount, []>(
      `SELECT code,type,disposition,COUNT(*) AS count FROM refusal_override
       GROUP BY code,type,disposition ORDER BY count DESC,code,type,disposition`,
    )
    .all()
  return { total: counts.reduce((sum, row) => sum + row.count, 0), counts }
}

export function renderRefusalOverrideReport(report: RefusalOverrideReport): string {
  if (report.counts.length === 0) return 'no refusal has been overridden'
  const rows = report.counts.map(
    (row) => `${String(row.count).padStart(6)}  ${row.code}  ${row.type}  ${row.disposition}`,
  )
  return [`${report.total} override(s)`, ' count  code  type  disposition', ...rows].join('\n')
}
