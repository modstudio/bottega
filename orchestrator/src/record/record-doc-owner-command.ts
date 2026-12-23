// concern: record-doc-owner-command
/** Presents the read-only doc owner report. */

import type { Database } from 'bun:sqlite'
import { openReadOnlyDatabase } from '../database/db.ts'
import { docOwnerReportExitCode, renderDocOwnerReport } from './record-doc-owner-report.ts'
import { gatherDocOwnerReport } from './record-doc-owner-report-gather.ts'

export async function recordDocOwnersCommand(
  presentation: { log(value: string): void; exitCode?(code: number): void },
  database?: Database,
  gather: typeof gatherDocOwnerReport = gatherDocOwnerReport,
): Promise<void> {
  const owned = database === undefined
  const local = database ?? openReadOnlyDatabase()
  try {
    const report = await gather(local)
    presentation.log(renderDocOwnerReport(report))
    presentation.exitCode?.(docOwnerReportExitCode(report))
  } finally {
    if (owned) local.close()
  }
}
