// concern: orchestration of authorized_keys apply, fresh proof and rollback
import { planSshBlock } from './ssh-render.ts'

export type KeySession = {
  original: string
  apply(next: string): Promise<string>
  retainRemoval(): Promise<void>
  finish(decision: 'commit' | 'restore'): Promise<void>
  close(): Promise<void>
}

export type RecordResult = {
  outcome: 'written' | 'absent' | 'unknown'
  writeError?: string
}

function unconfirmedFinish(
  removing: boolean,
  outcome: RecordResult['outcome'],
  writeFailure: string,
  retry: string,
  cause: unknown,
) {
  if (!removing)
    return new Error(
      `SSH key session did not acknowledge its final state${writeFailure}; retry ${retry}`,
      {
        cause,
      },
    )
  const state = {
    absent: 'Restoration failed and the record still names the login',
    written: 'Record removal was verified but the SSH session did not acknowledge completion',
    unknown: 'Record removal could not be verified',
  }[outcome]
  return new Error(`The managed block is off. ${state}${writeFailure}; retry ${retry} --forget`, {
    cause,
  })
}

async function finishTransaction(
  session: KeySession,
  removing: boolean,
  { outcome, writeError }: RecordResult,
  retry: string,
) {
  const commit = outcome === 'written' || (outcome === 'unknown' && removing)
  const writeFailure = writeError ? ` (record write failed: ${writeError})` : ''
  try {
    await session.finish(commit ? 'commit' : 'restore')
  } catch (error) {
    throw unconfirmedFinish(removing, outcome, writeFailure, retry, error)
  }
  if (outcome === 'absent')
    throw new Error(
      `SSH record change was absent and the previous key file was restored${writeFailure}; retry ${retry}`,
    )
  if (outcome === 'unknown') {
    const keyState = removing ? 'managed keys were removed' : 'previous key file was restored'
    const remedy = removing ? `${retry} --forget` : retry
    throw new Error(
      `SSH record change could not be verified${writeFailure}; ${keyState}; retry ${remedy}`,
    )
  }
}

export async function transactKeyBlock(input: {
  open(): Promise<KeySession>
  body: string | null | (() => Promise<string | undefined>)
  verify(contents: string): Promise<void>
  record?(): Promise<RecordResult>
  retry: string
}) {
  const session = await input.open()
  try {
    const body = typeof input.body === 'function' ? await input.body() : input.body
    if (body === undefined) {
      await session.finish('restore')
      return
    }
    // A top block leaves an unterminated unmanaged line byte-for-byte intact.
    const placement = session.original && !session.original.endsWith('\n') ? 'top' : 'bottom'
    const next = planSshBlock(session.original, 'authorized_keys', body, placement)
    const actual = await session.apply(next)
    if (actual !== next)
      throw new Error('authorized_keys read-back does not match the planned bytes')
    await input.verify(actual)
    const removing = body === null
    if (removing) await session.retainRemoval()
    const record = (await input.record?.()) ?? { outcome: 'written' }
    await finishTransaction(session, removing, record, input.retry)
  } finally {
    await session.close()
  }
}
