import { expect, test } from 'bun:test'
import {
  type ConfigValue,
  type ConfigValueRecordClient,
  ConfigValueRecordClientError,
} from './record-client.ts'
import { typedRotation } from './typed-rotation.ts'

test('typed re-seal takes a fresh data key once when its key is retired before the write', async () => {
  const row = { id: 'row', path: 'fixture/token', dekId: 'key-1', rowVersion: 1 } as ConfigValue
  const written: unknown[] = []
  const record = {
    get: async () => row,
    put: async ({ dekId }: { dekId: string }) => {
      written.push(dekId)
      if (written.length === 1)
        throw new ConfigValueRecordClientError(
          422,
          'data key is absent or retired; GET /v1/config/data-keys/current',
        )
    },
  } as unknown as ConfigValueRecordClient
  const keys = ['key-2', 'key-3']
  const rotation = typedRotation(record, async () => 'fixture plaintext')
  const moved = await rotation.reseal(row, 'fixture-space', async () => ({
    id: keys.shift()!,
    seal: () => 'fixture envelope',
  }))
  expect(moved).toBeTrue()
  expect(written).toEqual(['key-2', 'key-3'])
})
