// concern: authoritative lists of pinned workflow flows

import type { ListedLifecycleFlow } from '../../../shared/lifecycle-contract.ts'
import { lifecycleObligationRow } from './record-lifecycle-move-read.ts'
import { attemptRow, flowChangeRow } from './record-lifecycle-rows.ts'

type Row = Record<string, unknown>

export function listedFlow(
  row: Row,
  attempts: Row[],
  obligations: Row[],
  treePaths: string[],
  sqlite: boolean,
): ListedLifecycleFlow {
  return {
    id: String(row.id),
    change: flowChangeRow(row, sqlite),
    project: String(row.project_name),
    treePaths,
    workflow: { slug: String(row.workflow_slug), version: Number(row.workflow_n) },
    catalogue: { slug: String(row.catalogue_slug), version: Number(row.catalogue_n) },
    attempts: attempts.map((attempt) => attemptRow(attempt, sqlite)),
    obligations: obligations.map((obligation) => lifecycleObligationRow(obligation, sqlite)),
  }
}
