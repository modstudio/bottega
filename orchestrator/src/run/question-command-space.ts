// concern: CLI ownership of question rows
import { requestedSpace } from '../../../shared/command-space.ts'
import { requireRequestedRecordSpace } from '../../../shared/record-write-space.ts'
import { db } from '../database/db.ts'
import { questionsById } from '../question-store/question-store-read.ts'
import { commandSpaceIdentity } from '../record/record-command-space.ts'
import { openChainQuestions } from './question-open.ts'

export async function checkQuestionSpaceOwner(
  spaceId: unknown,
  memberships?: Awaited<ReturnType<typeof commandSpaceIdentity>>['memberships'],
) {
  const requested = requestedSpace()
  if (requested === undefined) return
  if (typeof spaceId !== 'string' || !spaceId)
    throw new Error('could not establish the question space; retry without --space')
  requireRequestedRecordSpace(
    requested,
    memberships ?? (await commandSpaceIdentity()).memberships,
    {
      kind: 'space',
      value: spaceId,
    },
  )
}

export async function checkQuestionCommandSpace(ids: readonly string[], runId?: string) {
  const requested = requestedSpace()
  if (requested === undefined) return
  const { memberships } = await commandSpaceIdentity()
  if (!ids.length && runId) {
    for (const row of await openChainQuestions<Record<string, unknown>>(db(), runId))
      await checkQuestionSpaceOwner(row.space_id, memberships)
    return
  }
  for (let offset = 0; offset < ids.length; offset += 100) {
    const batch = ids.slice(offset, offset + 100)
    const byId = new Map((await questionsById(db(), [...batch])).map((row) => [row.record_id, row]))
    for (const id of batch) {
      const row = byId.get(id)
      if (!row) throw new Error(`no question ${id}`)
      await checkQuestionSpaceOwner(row.space_id, memberships)
    }
  }
}
