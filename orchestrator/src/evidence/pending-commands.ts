// concern: evidence
/** Owns pending-evidence reporting and its nonzero result. Must not know CLI grammar. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { db, sessionId } from '../database/db.ts'
import { type LocalRowSpaceFilter, localRowSpaceFilter } from '../record/local-row-command-space.ts'
import { unrecordedPairsForSession } from '../score/duel.ts'
import { refusalScoreGuidanceFromPath } from '../score/refusal-guidance.ts'
import { pendingForSession } from './evidence-query.ts'
import { decideUnjudgedRunRemedy, renderUnjudgedRunRemedy } from './unjudged-run-remedy.ts'
export function pendingCommand(
  pairHint: (partner: { id: string; agent: string; reason?: string }) => string,
  presentation: { log(value: string): void; setExitCode(code: number): void },
  scope?: LocalRowSpaceFilter,
): void {
  const rows = pendingForSession(
    sessionId(),
    db(),
    localRowSpaceFilter('r.project_record_id', scope),
  )
  const pairs = unrecordedPairsForSession(
    sessionId(),
    localRowSpaceFilter('newer.project_record_id', scope),
    localRowSpaceFilter('older.project_record_id', scope),
  )
  if (!rows.length && !pairs.length) {
    presentation.log('nothing of yours is unscored or awaiting comparison')
    return
  }
  renderRows(rows, presentation)
  renderPairs(pairs, rows.length > 0, pairHint, presentation)
  presentation.log('\nOnly you know whether these answers were useful. An unscored run')
  presentation.log('teaches the router nothing, and a guessed score teaches it something false.')
  presentation.setExitCode(1)
}

function renderRows(
  rows: ReturnType<typeof pendingForSession>,
  presentation: { log(value: string): void },
): void {
  if (!rows.length) return
  presentation.log(`${rows.length} run${rows.length === 1 ? '' : 's'} you made are unscored:\n`)
  for (const row of rows) {
    const refusal = refusalScoreGuidanceFromPath(row.output_path, row.job)
    if (row.status === 'ok') {
      presentation.log(
        `  ${PLATFORM_SLUG} score ${row.record_id} <none|partial|full> [wrong|mixed|right]   # ${row.agent}/${row.job}  ${row.prompt_head.slice(0, 40)}${row.rescore ? '  rescore' : ''}`,
      )
    } else {
      const remedyKind = decideUnjudgedRunRemedy(row.failure_kind, row.agent)
      const remedy = renderUnjudgedRunRemedy(remedyKind, row.record_id)
      presentation.log(
        `  ${remedy}   # ${row.agent}/${row.job}  ${row.prompt_head.slice(0, 40)}  ${row.status}/${row.failure_kind ?? 'none'}${row.rescore ? '  rescore' : ''}`,
      )
    }
    if (refusal) presentation.log(`    ${refusal}`)
  }
}

function renderPairs(
  pairs: ReturnType<typeof unrecordedPairsForSession>,
  afterRows: boolean,
  pairHint: (partner: { id: string; agent: string; reason?: string }) => string,
  presentation: { log(value: string): void },
): void {
  if (!pairs.length) return
  presentation.log(
    `${afterRows ? '\n' : ''}${pairs.length} scored pair${pairs.length === 1 ? '' : 's'} await comparison:\n`,
  )
  for (const pair of pairs) {
    presentation.log(`  run ${pair.runId}`)
    presentation.log(
      `    ${pairHint({ id: pair.partnerId, agent: pair.partnerAgent, reason: pair.reason })}`,
    )
  }
}
