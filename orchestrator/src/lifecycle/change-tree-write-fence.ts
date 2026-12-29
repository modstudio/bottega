// concern: provision write ownership after a hosted fence

import type {
  LifecycleAttemptRecord,
  LifecycleChangeRecord,
} from '../../../shared/lifecycle-contract.ts'
import { RecordApiRequestError } from '../record/record-api-client-response.ts'
import type { LifecycleService } from './lifecycle-service.ts'

export class ProvisionClaimTaken extends Error {}

function isOwnedLease(change: LifecycleChangeRecord | null, session: string, machine: string) {
  return (
    change?.ownerSession === session &&
    change.ownerMachine === machine &&
    change.leaseUntil !== null &&
    Date.parse(change.leaseUntil) >= Date.now()
  )
}

function competingAttempt(rows: readonly LifecycleAttemptRecord[], number: number, runId: string) {
  return rows.some(
    (row) => row.stage === 'provision' && row.attempt === number && row.idempotencyKey !== runId,
  )
}

export function provisionWriteFence(input: {
  service: LifecycleService
  destination: Parameters<LifecycleService['get']>[1]
  change: LifecycleChangeRecord
  session: string
  runId: string
}) {
  const { service, destination, change, session, runId } = input
  let epoch = change.epoch
  let claimed: number | undefined
  const refresh = async () => {
    const current = await service.get(change.id, destination)
    if (
      !current ||
      !isOwnedLease(current, session, change.ownerMachine ?? current.ownerMachine ?? '')
    )
      return null
    const rows = await service.attempts({ changeId: change.id }, destination)
    return { current, rows }
  }
  async function protect<T>(write: (currentEpoch: number) => Promise<T>): Promise<T> {
    try {
      return await write(epoch)
    } catch (error) {
      if (
        !(error instanceof RecordApiRequestError) ||
        error.status !== 409 ||
        claimed === undefined
      )
        throw error
      const refreshed = await refresh()
      if (
        !refreshed ||
        refreshed.current.epoch === epoch ||
        !refreshed.rows.some(
          (row) =>
            row.stage === 'provision' &&
            row.attempt === claimed &&
            row.status === 'running' &&
            row.idempotencyKey === runId,
        )
      )
        throw error
      epoch = refreshed.current.epoch
      return write(epoch)
    }
  }
  const fenced: LifecycleService = {
    ...service,
    writeResourceIntent: (id, intent, target) =>
      protect((epoch) => service.writeResourceIntent(id, { ...intent, epoch }, target)),
    writeResourceObservation: (id, observation, target) =>
      protect((epoch) => service.writeResourceObservation(id, { ...observation, epoch }, target)),
    writeAttempt: async (id, attempt, target) => {
      if (attempt.status !== 'running')
        return protect((epoch) => service.writeAttempt(id, { ...attempt, epoch }, target))
      try {
        const row = await service.writeAttempt(
          id,
          { ...attempt, epoch, idempotencyKey: runId },
          target,
        )
        claimed = attempt.attempt
        return row
      } catch (error) {
        if (!(error instanceof RecordApiRequestError) || ![409, 500].includes(error.status ?? 0))
          throw error
        const refreshed = await refresh()
        if (
          refreshed &&
          (error.status === 409 || competingAttempt(refreshed.rows, attempt.attempt, runId))
        )
          throw new ProvisionClaimTaken(error.message, { cause: error })
        throw error
      }
    },
  }
  return fenced
}
