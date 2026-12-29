/**
 * The detached worker's entry point, and the only file that may not break.
 *
 * A detached run is a FRESH `bun` process that imports this concern's source at
 * spawn time. So editing the orchestrator kills every run launched during the
 * edit: the child dies on import, before any of our code runs, before it can
 * fill in the row `detach()` already claimed for it. The caller sees nothing —
 * `bottega run start` printed an id and exited — and half an hour later the stale sweep
 * marks the row `interrupted`, which reads as "the room did something" rather
 * than "the orchestrator was mid-edit".
 *
 * That is not hypothetical. On 2026-09-02 runs 620, 621 and 622 died within
 * sixteen seconds of each other, from another session's work in one application, while
 * this file's neighbor `agents.ts` was momentarily unparseable during a
 * refactor. That session lost three surveys and could only report that orch
 * "was dropping runs for a stretch". Nothing was charged to any agent —
 * `interrupted` is already excluded from evidence — but the work was gone and
 * the cause was invisible.
 *
 * WHY THIS FILE IS SEPARATE. `program.ts` statically imports the whole graph, so a
 * syntax error anywhere in it takes the process down before `main()` is
 * reached and no `try` inside `main()` can help. This entry imports almost
 * nothing statically and pulls the rest in dynamically, INSIDE a catch — so a
 * broken sibling becomes a recorded failure with a reason, instead of silence.
 *
 * The raw SQLite terminal write happens before the shared publication path: the
 * current rule is that recording the local failure must not depend on imports,
 * migrations, machine identity, or hosted-record publication all being healthy.
 */
import { Database } from 'bun:sqlite'
import { keepJournalSidecars } from '../database/wal-persistence.ts'
import { RefusalError } from '../refusal-error.ts'
import { isRunFinishFailed } from './run-finish-error.ts'

type RunDispatchSpec = import('../route/failover.ts').DetachSpec & {
  /** Agent whose MCP startup checks completed before the coordinator started. */
  dispatchMcpPreflightedAgent?: string
}

type ExecDependencies = {
  installTaskReader(): void | Promise<void>
}

export function startupFailureDiagnostic(error: unknown): string {
  if (error instanceof RefusalError) return error.message
  return String((error as Error)?.stack ?? error)
}

export function executorCallerToken(
  inherited: string | undefined,
  callerLineage: (own: string, parent: string | undefined) => string,
): string {
  return callerLineage('exec:run', inherited)
}

/** Record why this run never started, using as little of the codebase as possible. */
async function recordStartupFailure(id: string, reason: string): Promise<void> {
  if (!id) return
  const path = process.env.BOTTEGA_ORCHESTRATOR_DB
  if (!path) return
  let changed = 0
  try {
    const database = new Database(path, { readwrite: true, create: false })
    database.exec('PRAGMA busy_timeout = 15000')
    // Every writable open keeps the store's -wal/-shm sidecars after it closes — the one rule
    // ../database/wal-persistence.ts holds, imported here because this entry deliberately loads
    // as little of the store as it can. The last writer to close decides, and a sidecar-less WAL
    // store cannot be opened read-only afterwards.
    keepJournalSidecars(database)
    changed = database
      .query(
        `UPDATE run SET status='failed', error=?, failure_kind='harness',
                        own_failure_kind='harness', latency_ms=0
         WHERE record_id=? AND status = 'running'`,
      )
      // Keep this status predicate paired with run-startup-failure.ts's shared writer.
      .run(reason.slice(0, 2000), id).changes
    database.close()
  } catch (error) {
    console.error(
      `orch: run ${id} could not record its startup failure: ${startupFailureDiagnostic(error)}`,
    )
    return
  }
  if (changed !== 1) return
  try {
    const { publishFailedReservedRun } = await import('./run-startup-failure.ts')
    publishFailedReservedRun(id)
  } catch (error) {
    // Detached stdio is the run's coordinator.log. Publication is best effort
    // only after the self-contained write above has made the outcome durable.
    console.error(
      `orch: run ${id} could not publish its startup failure: ${startupFailureDiagnostic(error)}`,
    )
  }
}

export async function main(
  argv: string[],
  { installTaskReader }: ExecDependencies,
): Promise<number> {
  let requestWindowTimer: ReturnType<typeof setInterval> | undefined
  let finishRequestWindow: (() => void) | undefined
  const [idArg, promptPath, jobName, specJson] = argv
  const id = idArg ?? ''
  try {
    await installTaskReader()
    const { CALLER_ENVIRONMENT_KEY, callerLineage } = await import(
      '../../../shared/record-caller.ts'
    )
    process.env[CALLER_ENVIRONMENT_KEY] = executorCallerToken(
      process.env[CALLER_ENVIRONMENT_KEY],
      callerLineage,
    )
    const { recordRequestCount } = await import('../../../shared/record-request-headers.ts')
    const {
      exceedsLongLivedRecordRequestRate,
      LONG_LIVED_RECORD_REQUEST_ALLOWANCE,
      LONG_LIVED_RECORD_REQUESTS_PER_WINDOW_MAX,
      LONG_LIVED_RECORD_REQUEST_WINDOW_MS,
    } = await import('./run-record-request-rate.ts')
    const { recordRunWarning } = await import('../events.ts')
    let requestWindowIndex = 1
    let requestCountAtWindowStart = recordRequestCount()
    const closeRequestWindow = (): void => {
      const currentCount = recordRequestCount()
      const count = currentCount - requestCountAtWindowStart
      if (id && exceedsLongLivedRecordRequestRate({ count, windowIndex: requestWindowIndex })) {
        recordRunWarning(
          id,
          `long-lived record request rate exceeded: ${count} requests in window ${requestWindowIndex}; allowance ${LONG_LIVED_RECORD_REQUEST_ALLOWANCE} requests in the first window; bound ${LONG_LIVED_RECORD_REQUESTS_PER_WINDOW_MAX} requests per ${LONG_LIVED_RECORD_REQUEST_WINDOW_MS / 1_000}-second window`,
        )
      }
      requestCountAtWindowStart = currentCount
      requestWindowIndex += 1
    }
    const closeRequestWindowSafely = (): void => {
      try {
        closeRequestWindow()
      } catch (error) {
        console.error(
          `orch: run ${id} could not record its request-rate warning: ${startupFailureDiagnostic(error)}`,
        )
      }
    }
    requestWindowTimer = setInterval(closeRequestWindowSafely, LONG_LIVED_RECORD_REQUEST_WINDOW_MS)
    requestWindowTimer.unref()
    finishRequestWindow = closeRequestWindowSafely
    if (!id || !promptPath || !jobName)
      throw new Error('__exec <run-id> <prompt-file> <job> [spec]')
    const { readFileSync } = await import('node:fs')
    const { registerStandardRuntime } = await import('../runtime/runtime-registration.ts')
    registerStandardRuntime()
    const { run } = await import('./run.ts')
    const { detachedRunOptions } = await import('../route/failover.ts')
    const { renewTaskClaim } = await import('../workflow/workflow-task-claim.ts')
    const spec = JSON.parse(specJson ?? '{}') as RunDispatchSpec
    const prompt = readFileSync(promptPath, 'utf8')
    const { db } = await import('../database/db.ts')
    const continuation = db()
      .query('SELECT continuation_message_sha FROM run WHERE record_id=?')
      .get(id) as { continuation_message_sha: string | null } | null
    if (!continuation) throw new Error(`run ${id} disappeared before coordinator launch`)
    const { assertContinuationPromptCarriesPersistedMessage } = await import(
      './continuation-message.ts'
    )
    assertContinuationPromptCarriesPersistedMessage(
      prompt,
      continuation.continuation_message_sha,
      spec.resume?.continuationMessage,
    )
    await run(
      {
        ...detachedRunOptions(jobName, prompt, id, spec),
        dispatchMcpPreflightedAgent: spec.dispatchMcpPreflightedAgent,
        verifiedTreeDestination: spec.verifiedTreeDestination,
      },
      { renewTaskClaim },
    )
    return 0
  } catch (e) {
    const message = String((e as Error)?.message ?? e)
    const diagnostic = startupFailureDiagnostic(e)
    const runFinishFailed = isRunFinishFailed(e)
    /**
     * A failure BEFORE the agent ran is the orchestrator's, not the agent's.
     *
     * An unmarked throw means the run never really started — a broken import,
     * an unreadable prompt file, a malformed spec — so recordStartupFailure
     * records it. A runFinishFailed-marked throw means the terminal fallback
     * already recorded the outcome, so this catch only prints the finish failure.
     * `harness` is the kind this codebase already reserves for "orchestrator was
     * wrong", and like `unreachable` and `interrupted` it is never counted as
     * evidence about an agent.
     */
    if (!runFinishFailed) await recordStartupFailure(id, message)
    console.error(
      `orch: run ${id} ${runFinishFailed ? 'finish failed' : 'could not start'}: ${diagnostic}`,
    )
    return 1
  } finally {
    if (requestWindowTimer) clearInterval(requestWindowTimer)
    finishRequestWindow?.()
  }
}
