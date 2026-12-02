import { expect, test } from 'bun:test'
import { isHostedRevisionConflictRefusal } from './hosted-refusal.ts'
import { hostedPushChanges } from './task-client.ts'

test('push client keeps revision-conflict detail from a 409 refusal', async () => {
  const refusal = {
    error: 'hub_task FIX-1 field title changed; now "hosted"',
    code: 'revision-conflict',
    reason: 'stale-revision',
    condition: 'field title still has its previous value',
    currentRevision: '12',
    index: 1,
    table: 'hub_task',
    id: '01990000-0000-7000-8000-000000002583',
    field: 'title',
    currentValue: 'hosted',
  }
  let caught: unknown
  try {
    await hostedPushChanges([], {
      baseUrl: 'https://hub.example.test',
      token: 'session',
      recordSpace: 'space-a',
      fetch: async () => Response.json(refusal, { status: 409 }),
    })
  } catch (error) {
    caught = error
  }

  expect(isHostedRevisionConflictRefusal(caught)).toBe(true)
  expect(caught).toMatchObject({
    status: 409,
    table: refusal.table,
    id: refusal.id,
    index: refusal.index,
    field: refusal.field,
    currentValue: refusal.currentValue,
    currentRevision: refusal.currentRevision,
  })
  expect((caught as Error).message).toContain(refusal.error)
})
