import { expect, mock, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { idleRecordApiDeps, idleSubjectDeps } from '../../test/fixtures/record-api.ts'
import { recordApiTestApp } from '../../test/fixtures/record-api-app.ts'
import { identity } from './record-api-identity.fixture.ts'
import type { RecordIdentity } from './record-auth.ts'
import { machineCredentialName } from './record-machine-credentials.ts'

const id = '01990000-0000-7000-8000-000000000001'
const otherId = '01990000-0000-7000-8000-000000000002'
const machineKeyId = 'AAAAAAAAAAAAAAAAAAAAAA'
const routeIdentity = { ...identity, activeSpaceId: id }
const appWith = (session: RecordIdentity | null, overrides: Record<string, unknown> = {}) =>
  recordApiTestApp(session, { ...idleSubjectDeps(), ...idleRecordApiDeps() }, overrides)

test('machine credential routes mint only from a session and list or delete for either identity', async () => {
  const credential = {
    id: 'credential-a',
    name: machineCredentialName(machineKeyId),
    machineId: machineKeyId,
    start: 'abc123',
    createdAt: '2026-12-01T00:00:00.000Z',
    lastRequest: null,
  }
  const mint = mock(async () => ({ ...credential, key: 'plaintext-once' }))
  const remove = mock(async () => true)
  const app = appWith(routeIdentity, {
    mintMachineCredential: mint,
    listMachineCredentials: async () => [credential],
    deleteMachineCredential: remove,
  })
  const minted = await app.request('/v1/config/machine-credentials', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ machineId: machineKeyId, spaceId: id }),
  })
  expect([minted.status, await minted.json()]).toEqual([
    201,
    { ...credential, key: 'plaintext-once' },
  ])
  expect((await (await app.request('/v1/config/machine-credentials')).json()).credentials).toEqual([
    credential,
  ])
  expect(
    await (
      await app.request(`/v1/config/machine-credentials/${machineKeyId}`, { method: 'DELETE' })
    ).json(),
  ).toEqual({ deleted: true })
  const invalidDelete = await app.request(`/v1/config/machine-credentials/${id}`, {
    method: 'DELETE',
  })
  expect([invalidDelete.status, await invalidDelete.json()]).toEqual([
    400,
    { error: 'invalid machine key id' },
  ])
  expect(remove).toHaveBeenCalledTimes(1)

  const machineApp = appWith(
    { ...routeIdentity, machine: machineCredentialName(machineKeyId) },
    { mintMachineCredential: mint },
  )
  expect(
    (
      await machineApp.request('/v1/config/machine-credentials', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ machineId: machineKeyId, spaceId: id }),
      })
    ).status,
  ).toBe(403)
  expect(mint).toHaveBeenCalledTimes(1)
})

test('machine credential mint rejects a UUID machine id at the edge', async () => {
  const mint = mock(async () => {
    throw new Error('must not mint')
  })
  const response = await appWith(routeIdentity, { mintMachineCredential: mint }).request(
    '/v1/config/machine-credentials',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ machineId: id, spaceId: id }),
    },
  )

  expect([response.status, await response.json()]).toEqual([
    400,
    { error: 'invalid machine key body' },
  ])
  expect(mint).not.toHaveBeenCalled()
})

test('machine credential mint refuses a body space other than the active space', async () => {
  const mint = mock(async () => {
    throw new Error('must not mint')
  })
  const response = await appWith(routeIdentity, { mintMachineCredential: mint }).request(
    '/v1/config/machine-credentials',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ machineId: machineKeyId, spaceId: otherId }),
    },
  )

  expect([response.status, await response.json()]).toEqual([
    403,
    {
      error: 'machine credential space is not the active record space',
      remedy: `run \`${PLATFORM_SLUG} record space switch <slug>\` to select the credential space, then approve the machine again`,
    },
  ])
  expect(mint).not.toHaveBeenCalled()
})
