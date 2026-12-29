// concern: orchestration of authorized_keys apply, fresh proof and rollback
import { planSshBlock } from './ssh-render.ts'

export type KeySession = {
  original: string
  apply(next: string): Promise<string>
  retainRemoval(): Promise<void>
  finish(decision: 'commit' | 'restore'): Promise<void>
  close(): Promise<void>
}

type RecordResult = 'written' | 'absent' | 'unknown'

function unconfirmedFinish(removing: boolean, record: RecordResult, retry: string, cause: unknown) {
  if (!removing)
    return new Error(`SSH key session did not acknowledge its final state; retry ${retry}`, {
      cause,
    })
  const state = {
    absent: 'Restoration failed and the record still names the login',
    written: 'Record removal was verified but the SSH session did not acknowledge completion',
    unknown: 'Record removal could not be verified',
  }[record]
  return new Error(`The managed block is off. ${state}; retry ${retry}`, { cause })
}

export async function transactKeyBlock(input: {
  open(): Promise<KeySession>
  body: string | null
  verify(contents: string): Promise<void>
  record?(): Promise<RecordResult>
  retry: string
}) {
  const session = await input.open()
  try {
    // A top block leaves an unterminated unmanaged line byte-for-byte intact.
    const placement = session.original && !session.original.endsWith('\n') ? 'top' : 'bottom'
    const next = planSshBlock(session.original, 'authorized_keys', input.body, placement)
    const actual = await session.apply(next)
    if (actual !== next)
      throw new Error('authorized_keys read-back does not match the planned bytes')
    await input.verify(actual)
    const removing = input.body === null
    if (removing) await session.retainRemoval()
    const record = (await input.record?.()) ?? 'written'
    const commit = record === 'written' || (record === 'unknown' && removing)
    try {
      await session.finish(commit ? 'commit' : 'restore')
    } catch (error) {
      throw unconfirmedFinish(removing, record, input.retry, error)
    }
    if (record === 'absent')
      throw new Error(
        `SSH record change was absent and the previous key file was restored; retry ${input.retry}`,
      )
    if (record === 'unknown')
      throw new Error(
        `SSH record change could not be verified; ${removing ? 'managed keys were removed' : 'previous key file was restored'}; retry ${input.retry}`,
      )
  } finally {
    await session.close()
  }
}
