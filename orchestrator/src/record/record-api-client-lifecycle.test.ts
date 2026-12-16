import { expect, test } from 'bun:test'
import { LIFECYCLE_CHANGES_PAGE_LIMIT } from '../../../shared/record-paging-contract.ts'
import { recordLifecycleClient } from './record-api-client-lifecycle.ts'

const destination = { destinationSpaceId: '01990000-0000-7000-8000-000000000001' }

test('lifecycle list cursors round-trip through the client', async () => {
  const paths: string[] = []
  const nextCursor = '01990000-0000-7000-8000-000000029099'
  const client = recordLifecycleClient(async (path) => {
    paths.push(path)
    return { items: [], nextCursor } as never
  })

  const first = await client.listLifecycleChanges(
    { projectId: '01990000-0000-7000-8000-000000029065', taskKey: 'DEV-2906' },
    destination,
  )
  expect(first.nextCursor).toBe(nextCursor)
  await client.listLifecycleChanges(
    {
      projectId: '01990000-0000-7000-8000-000000029065',
      taskKey: 'DEV-2906',
      after: first.nextCursor ?? undefined,
    },
    destination,
  )
  expect(paths).toEqual([
    `/v1/lifecycle/changes?projectId=01990000-0000-7000-8000-000000029065&limit=${LIFECYCLE_CHANGES_PAGE_LIMIT}&taskKey=DEV-2906`,
    `/v1/lifecycle/changes?projectId=01990000-0000-7000-8000-000000029065&limit=${LIFECYCLE_CHANGES_PAGE_LIMIT}&taskKey=DEV-2906&after=${nextCursor}`,
  ])
})
