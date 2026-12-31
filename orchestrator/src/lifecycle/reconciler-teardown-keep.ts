// concern: change-tree teardown keep observation

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { ChangeTreeRow as Row } from './change-tree-recorded-rows.ts'
import type { LifecycleService } from './lifecycle-service.ts'

export function keepAttemptNumber(
  changeAttempt: number,
  attempts: readonly { stage: string; attempt: number; status: string }[],
): number {
  const clean = attempts.find(
    (attempt) => attempt.stage === 'clean' && attempt.attempt === changeAttempt,
  )
  return clean && ['done', 'failed', 'skipped', 'compensated'].includes(clean.status)
    ? changeAttempt + 1
    : changeAttempt
}

export async function recordTeardownKeep(input: {
  row: Row
  service: LifecycleService
  ownerSession: string
  message: string
}): Promise<void> {
  const attempts = await input.service.attempts(
    { changeId: input.row.change.id },
    input.row.destination,
  )
  let attempt = keepAttemptNumber(input.row.change.attempt, attempts)
  const waiting = attempts.find(
    (existing) =>
      existing.stage === 'clean' && existing.attempt === attempt && existing.status === 'waiting',
  )
  if (waiting?.error === input.message) return
  if (waiting) {
    const highestCleanAttempt = Math.max(
      ...attempts
        .filter((existing) => existing.stage === 'clean')
        .map((existing) => existing.attempt),
    )
    attempt = highestCleanAttempt + 1
  }
  const written = await input.service.writeAttempt(
    input.row.change.id,
    {
      session: input.ownerSession,
      epoch: input.row.change.epoch,
      stage: 'clean',
      attempt,
      status: 'waiting',
      error: input.message,
      remedy: input.message.startsWith('kept branch ')
        ? `land the branch, or dispose it with \`${PLATFORM_SLUG} tree branch dispose ${input.row.projectName}:${input.row.tree.branch}\``
        : `commit the files, or run ${PLATFORM_SLUG} tree reclaim ${input.row.change.taskKey ?? input.row.change.id}`,
    },
    input.row.destination,
  )
  if (!written) {
    const error = new Error('lifecycle keep attempt write was fenced or refused')
    ;(error as Error & { code: string }).code = 'lifecycle_write_fenced'
    throw error
  }
}
