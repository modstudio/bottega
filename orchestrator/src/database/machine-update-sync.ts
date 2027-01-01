// concern: machine update collection verification
import { type BoundedResult, startBounded } from '../../../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  type CollectionLease,
  type CollectorLeg,
  collectionLeaseSchema,
  collectorLegsSchema,
} from '../../../shared/collector-command-schema.ts'
import { resolveHostedUrl } from '../../../shared/hosted-url.ts'
import { RecordApiRequestError, recordApiClient } from '../record/record-api-client.ts'
import { recordSessionPresent } from '../record/record-session.ts'

export const UPDATE_SYNC_EXIT_CODE = 78
const UPDATE_SYNC_BOUND_MS = 5 * 60_000
const PROGRESS_INTERVAL_MS = 60_000
const POLL_INTERVAL_MS = 5_000
const COLLECTOR_REMEDY = `run ${PLATFORM_SLUG} record collector-legs`

export class MachineUpdateSyncError extends Error {
  readonly exitCode = UPDATE_SYNC_EXIT_CODE

  constructor(detail: string) {
    super(`Code is updated. Sync is incomplete. ${detail}; ${COLLECTOR_REMEDY}`)
  }
}

type SyncDependencies = {
  hostedUrl: () => string | undefined
  hasSession: () => boolean
  reachable: () => Promise<boolean>
  command: (args: string[], signal: AbortSignal) => Promise<BoundedResult>
  now: () => number
  sleep: (ms: number) => Promise<void>
}

function fresh(leg: CollectorLeg | undefined, since: number): boolean {
  return [leg?.lastSuccessAt, leg?.lastErrorAt].some((value) =>
    value ? Date.parse(value) >= since : false,
  )
}

function collectorOutcome(leg: CollectorLeg | undefined, source: string, checked: boolean) {
  if (!leg) return { failed: true, message: `${source}: could not read collector state` }
  const failed = leg.status === 'failing' || leg.status === 'unreadable'
  // The schema requires the count on the one collector that sets rows aside.
  const count = leg.quarantinedRows ?? 0
  const reason = failed ? leg.lastError : leg.oldestQuarantinedRow?.constraintError
  const status = checked ? '' : 'not checked yet'
  const detail = [status, reason].filter(Boolean).join(', ')
  return {
    failed: failed || count > 0,
    message:
      failed || count || !checked
        ? `${source}: ${detail || 'collection incomplete'} (${count} rows set aside)`
        : '',
  }
}

async function hostedReachable(): Promise<boolean> {
  try {
    await recordApiClient().whoami()
    return true
  } catch (error) {
    return error instanceof RecordApiRequestError && error.kind === 'refused'
  }
}

function collectionReader(command: SyncDependencies['command'], signal: AbortSignal) {
  async function read(verb: 'lease' | 'collector-legs'): Promise<unknown> {
    const result = await command(['record', verb, '--json'], signal)
    if (result.exitCode !== 0)
      throw new MachineUpdateSyncError(
        `could not read ${verb} (exit ${result.exitCode}) ${result.stderr.trim()}`,
      )
    return JSON.parse(result.stdout)
  }
  return {
    lease: async () => {
      const value = await read('lease')
      const result = collectionLeaseSchema.safeParse(value)
      if (result.success) return result.data
      const sources = collectionLeaseSchema.pick({ expectedCollectors: true }).safeParse(value)
      const names = sources.success
        ? sources.data.expectedCollectors.join(', ')
        : 'expected collectors'
      throw new MachineUpdateSyncError(
        `${names}: invalid record lease data (${result.error.issues[0]?.path.join('.')})`,
      )
    },
    legs: async (sources: readonly string[]) => {
      const result = collectorLegsSchema.safeParse(await read('collector-legs'))
      if (result.success) return result.data
      throw new MachineUpdateSyncError(
        `${sources.join(', ')}: invalid record collector-legs data (${result.error.issues[0]?.path.join('.')})`,
      )
    },
    pull: () => command(['record', 'pull'], signal),
  }
}

function collectorResults(
  observation: CollectionLease,
  legs: readonly CollectorLeg[],
  since: number,
) {
  const startedAt = Date.parse(observation.revision?.startedAt ?? '')
  const checkedSince = Number.isFinite(startedAt) ? Math.max(since, startedAt) : since
  const current = !observation.watcher || observation.revision?.current === true
  return observation.expectedCollectors.map((source) => {
    const leg = legs.find((row) => row.source === source)
    const checked = current && fresh(leg, checkedSince)
    return { checked, ...collectorOutcome(leg, source, checked) }
  })
}

async function observeCollection(
  log: (line: string) => void,
  since: number,
  deps: SyncDependencies,
) {
  const deadline = deps.now() + UPDATE_SYNC_BOUND_MS
  const read = collectionReader(deps.command, AbortSignal.timeout(UPDATE_SYNC_BOUND_MS))
  let lastReport = deps.now() - PROGRESS_INTERVAL_MS
  let pull: BoundedResult | undefined

  for (;;) {
    let observation = await read.lease()
    if (!observation.watcher && pull === undefined) {
      pull = await read.pull()
      observation = await read.lease()
    }
    const outcome = collectorResults(
      observation,
      await read.legs(observation.expectedCollectors),
      since,
    )
    const pending = outcome.filter((result) => !result.checked).length
    const now = deps.now()
    if (!observation.watcher || pending === 0 || now >= deadline)
      return { outcome, pull, skipped: observation.skippedCollectors }
    if (now - lastReport >= PROGRESS_INTERVAL_MS) {
      log(`Waiting for collector results from the installed code (${pending} pending)`)
      lastReport = now
    }
    await deps.sleep(Math.min(POLL_INTERVAL_MS, deadline - now))
    if (deps.now() >= deadline) return { outcome, pull, skipped: observation.skippedCollectors }
  }
}

async function verifyCollection(
  log: (line: string) => void,
  since: number,
  deps: SyncDependencies,
) {
  const { outcome, pull, skipped } = await observeCollection(log, since, deps)
  for (const { project, reason } of skipped) log(`Sync check skipped for ${project}. ${reason}`)
  const failed = outcome.some((result) => result.failed)
  const lines = outcome.map(({ message }) => message).filter(Boolean)
  if (pull && pull.exitCode !== 0 && !failed) {
    lines.push(
      `collection pass could not be completed: ${pull.stderr.trim() || `exit ${pull.exitCode}`}`,
    )
  }
  if (failed || (pull && pull.exitCode !== 0)) throw new MachineUpdateSyncError(lines.join('\n'))
  for (const line of lines) log(line)
  if (!lines.length) log('Sync checked. All collectors are working.')
}

export async function verifyMachineUpdateSync(
  presentation: { log(line: string): void },
  binary: string,
  since: number,
  dependencies: Partial<SyncDependencies> = {},
): Promise<void> {
  const deps: SyncDependencies = {
    hostedUrl: resolveHostedUrl,
    hasSession: recordSessionPresent,
    reachable: hostedReachable,
    command: (args, signal) =>
      startBounded([binary, ...args], {
        budget: 'machine-update',
        signal,
      }),
    now: Date.now,
    sleep: (ms) => Bun.sleep(ms),
    ...dependencies,
  }
  const url = deps.hostedUrl()
  if (!url || !deps.hasSession()) {
    presentation.log(
      `Sync check skipped. ${url ? 'No record session' : 'No hosted record configured'}.`,
    )
    return
  }
  const unreachable = `Sync was not checked. The hosted record could not be reached. Run ${PLATFORM_SLUG} record doctor.`
  if (!(await deps.reachable())) {
    presentation.log(unreachable)
    return
  }
  try {
    await verifyCollection((line) => presentation.log(line), since, deps)
  } catch (error) {
    if (!(await deps.reachable())) {
      presentation.log(unreachable)
      return
    }
    if (error instanceof MachineUpdateSyncError) throw error
    throw new MachineUpdateSyncError(error instanceof Error ? error.message : String(error))
  }
}
