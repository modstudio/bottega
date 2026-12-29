// concern: run-control
/** Owns collection command behavior and exit mappings. Must not know CLI grammar. */
import type { Database } from 'bun:sqlite'
import { askTypedQuestionClient } from '../../../shared/typed-question/client.ts'
import { writeOnOneShotConnection } from '../database/db.ts'
import { formatPeek, peekRun } from '../events.ts'
import { resolveRecordedRunJob } from '../jobs/jobs.ts'
import { resolveRunIdentifier } from '../run/run-identifier.ts'
import { closeStaleChainQuestions, reapStale, repairAskingTurns } from '../run/run-liveness.ts'
import { focusedTestObservations } from '../run/run-test-outcome.ts'
import { terminalSharedGitConfigForRecordedRun } from '../run/shared-git-config-run.ts'
import { isSyntheticLifecycleJob } from '../run/synthetic-lifecycle-job.ts'
import { recordTypedQuestionAnswer } from '../typed-question/typed-question-answer-store.ts'
import { collectResult, collectWait, resolveFailover, thinOutputWarning } from './collect.ts'
import { findingDuplicateSuggestions } from './finding-duplicate-suggestions.ts'

type Presentation = {
  log(...values: unknown[]): void
  error(...values: unknown[]): void
  exit(code: number): never
}

export function peekCommand(
  id: string,
  options: { events?: number; json: boolean },
  presentation: Presentation,
): void {
  if (options.events !== undefined && (!Number.isInteger(options.events) || options.events < 0))
    throw new Error('--events must be a non-negative integer')
  const summary = peekRun(id, { events: options.events })
  presentation.log(options.json ? JSON.stringify(summary) : formatPeek(summary))
}

/** Runs after the result is printed, so a slow or unreachable Jev never delays it. */
async function presentDuplicateSuggestions(
  database: Database,
  runRecordId: string,
  presentation: Presentation,
  ask: typeof askTypedQuestionClient,
): Promise<void> {
  // `run result` reads the store read-only; the answer row is its one write.
  const suggestions = await findingDuplicateSuggestions(database, runRecordId, {
    ask,
    record: (row) => writeOnOneShotConnection((store) => recordTypedQuestionAnswer(row, store)),
  })
  for (const line of suggestions.lines) presentation.log(line)
  if (suggestions.skipped) {
    presentation.log(`${suggestions.skipped} duplicate-finding pairs skipped at the invocation cap`)
  }
}

export async function resultCommand(
  database: Database,
  argv: string[],
  scoreSuffix: (jobName: string) => string,
  presentation: Presentation,
  ask: typeof askTypedQuestionClient = askTypedQuestionClient,
): Promise<void> {
  await collectResult(
    database,
    argv,
    scoreSuffix,
    presentation,
    (job, branch, mintedBranch) =>
      !isSyntheticLifecycleJob(job) &&
      resolveRecordedRunJob({ job, branch, minted_branch: mintedBranch }).writesRepo,
    focusedTestObservations,
  )
  const chain = resolveFailover(database, resolveRunIdentifier(database, argv[1] ?? ''))
  await presentDuplicateSuggestions(database, chain.finalId, presentation, ask)
  const row = database
    .query(
      'SELECT job, status, latency_ms, probe, output_path, branch, minted_branch FROM run WHERE record_id=?',
    )
    .get(chain.finalId) as {
    job: string
    status: string
    latency_ms: number | null
    probe: number
    output_path: string | null
    branch: string | null
    minted_branch: string | null
  }
  if (isSyntheticLifecycleJob(row.job)) return
  const recordedJob = resolveRecordedRunJob(row)
  if (!recordedJob.declared && !recordedJob.writesRepo) return
  const warning = thinOutputWarning({
    ...row,
    writesRepo: recordedJob.writesRepo,
  })
  if (warning) presentation.error(warning)
}

export async function waitCommand(database: Database, argv: string[]): Promise<void> {
  await collectWait(database, argv, async () => {
    const repairedAt = new Date().toISOString()
    repairAskingTurns(database, repairedAt)
    const observed = reapStale(database, terminalSharedGitConfigForRecordedRun)
    await closeStaleChainQuestions(database, { throttled: true })
    return observed
  })
}
