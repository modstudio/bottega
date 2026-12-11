import { expect, test } from 'bun:test'
import { ConfigClientError } from './config-client.ts'
import { createConfigValueRecordReadClient } from './config-store-read.ts'

const destination = { destinationSpaceId: 'fixture-space' }

test('a config value transport failure is classified as unreachable', async () => {
  const client = createConfigValueRecordReadClient({
    baseUrl: 'https://record.example',
    token: 'fixture-token',
    transport: async () => {
      throw new Error('connection dropped')
    },
  })

  const error = await client.list({}, destination).catch((cause) => cause)
  expect(error).toBeInstanceOf(ConfigClientError)
  expect(error).toMatchObject({ reason: 'unreachable', route: '/v1/config/values?limit=100' })
})

test('a non-JSON config value response is classified with its status', async () => {
  const client = createConfigValueRecordReadClient({
    baseUrl: 'https://record.example',
    token: 'fixture-token',
    transport: async () => new Response('upstream failed', { status: 502 }),
  })

  const error = await client.list({}, destination).catch((cause) => cause)
  expect(error).toBeInstanceOf(ConfigClientError)
  expect(error).toMatchObject({
    reason: 'response',
    route: '/v1/config/values?limit=100',
    status: 502,
  })
  expect(error).not.toBeInstanceOf(SyntaxError)
})
