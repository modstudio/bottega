import { expect, mock, test } from 'bun:test'
import { recordSpaceMembershipRefusal } from '../../../shared/record-remedies.ts'
import { idleRecordApiDeps, idleSubjectDeps } from '../../test/fixtures/record-api.ts'
import { recordApiTestApp } from '../../test/fixtures/record-api-app.ts'
import { identity } from './record-api-identity.fixture.ts'
import type { RecordIdentity } from './record-auth.ts'
import { machineCredentialName } from './record-machine-credentials.ts'

const id = '01990000-0000-7000-8000-000000000001'
const otherId = '01990000-0000-7000-8000-000000000002'
const machineKeyId = 'AAAAAAAAAAAAAAAAAAAAAA'
const member = (spaceId: string, permission: 'read' | 'write') => ({
  space_id: spaceId,
  name: spaceId,
  slug: spaceId,
  role: 'owner' as const,
  permission,
})
const routeIdentity = {
  ...identity,
  activeSpaceId: id,
  memberships: [member(id, 'write'), member(otherId, 'write')],
}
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

test('machine credential list and delete use the requested space and default to the active space', async () => {
  const listed: Array<string | null> = []
  const deleted: Array<string | null> = []
  const app = appWith(routeIdentity, {
    listMachineCredentials: async (_headers: Headers, spaceId: string | null) => {
      listed.push(spaceId)
      return []
    },
    deleteMachineCredential: async (
      _headers: Headers,
      spaceId: string | null,
      _machineId: string,
    ) => {
      deleted.push(spaceId)
      return true
    },
  })

  expect((await app.request('/v1/config/machine-credentials')).status).toBe(200)
  expect(
    (await app.request(`/v1/config/machine-credentials/${machineKeyId}`, { method: 'DELETE' }))
      .status,
  ).toBe(200)
  expect(
    (
      await app.request('/v1/config/machine-credentials', {
        headers: { 'x-record-space': otherId },
      })
    ).status,
  ).toBe(200)
  expect(
    (
      await app.request(`/v1/config/machine-credentials/${machineKeyId}`, {
        method: 'DELETE',
        headers: { 'x-record-space': otherId },
      })
    ).status,
  ).toBe(200)

  expect(listed).toEqual([id, otherId])
  expect(deleted).toEqual([id, otherId])
})

test('machine credential routes refuse a requested space outside the identity memberships', async () => {
  const list = mock(async () => [])
  const remove = mock(async () => true)
  const stranger = '01990000-0000-7000-8000-000000000003'
  const app = appWith(routeIdentity, {
    listMachineCredentials: list,
    deleteMachineCredential: remove,
  })
  const request = (method: 'GET' | 'DELETE') =>
    app.request(
      method === 'GET'
        ? '/v1/config/machine-credentials'
        : `/v1/config/machine-credentials/${machineKeyId}`,
      { method, headers: { 'x-record-space': stranger } },
    )

  for (const method of ['GET', 'DELETE'] as const) {
    const response = await request(method)
    expect([response.status, await response.json()]).toEqual([
      403,
      {
        error: `signed-in user is not a member of record space ${stranger}`,
        remedy: recordSpaceMembershipRefusal(stranger),
      },
    ])
  }
  expect(list).not.toHaveBeenCalled()
  expect(remove).not.toHaveBeenCalled()
})

test('a read-only member may list machine credentials but may not delete them', async () => {
  const list = mock(async () => [])
  const remove = mock(async () => true)
  const readOnly = { ...routeIdentity, memberships: [member(id, 'write'), member(otherId, 'read')] }
  const app = appWith(readOnly, {
    listMachineCredentials: list,
    deleteMachineCredential: remove,
  })

  const listed = await app.request('/v1/config/machine-credentials', {
    headers: { 'x-record-space': otherId },
  })
  const deleted = await app.request(`/v1/config/machine-credentials/${machineKeyId}`, {
    method: 'DELETE',
    headers: { 'x-record-space': otherId },
  })

  expect(listed.status).toBe(200)
  expect(deleted.status).toBe(403)
  expect(list).toHaveBeenCalledTimes(1)
  expect(remove).not.toHaveBeenCalled()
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

const mintBody = (spaceId: string) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ machineId: machineKeyId, spaceId }),
})

test('machine credential mint accepts a member space other than the active space and binds it', async () => {
  const mint = mock(
    async (_headers: Headers, _identity: RecordIdentity, input: { spaceId: string }) => ({
      id: 'credential-b',
      name: machineCredentialName(machineKeyId),
      start: null,
      key: `key-for-${input.spaceId}`,
    }),
  )
  const response = await appWith(routeIdentity, { mintMachineCredential: mint }).request(
    '/v1/config/machine-credentials',
    mintBody(otherId),
  )

  expect(response.status).toBe(201)
  expect((await response.json()).key).toBe(`key-for-${otherId}`)
  expect(mint.mock.calls[0]?.[2]?.spaceId).toBe(otherId)
})

test('machine credential mint refuses a space the identity is not a member of', async () => {
  const mint = mock(async () => {
    throw new Error('must not mint')
  })
  const stranger = '01990000-0000-7000-8000-000000000003'
  const response = await appWith(routeIdentity, { mintMachineCredential: mint }).request(
    '/v1/config/machine-credentials',
    mintBody(stranger),
  )

  expect([response.status, await response.json()]).toEqual([
    403,
    {
      error: `signed-in user is not a member of record space ${stranger}`,
      remedy: recordSpaceMembershipRefusal(stranger),
    },
  ])
  expect(mint).not.toHaveBeenCalled()
})

test('machine credential mint refuses a read-only member space', async () => {
  const mint = mock(async () => {
    throw new Error('must not mint')
  })
  const readOnly = { ...routeIdentity, memberships: [member(id, 'write'), member(otherId, 'read')] }
  const response = await appWith(readOnly, { mintMachineCredential: mint }).request(
    '/v1/config/machine-credentials',
    mintBody(otherId),
  )

  expect(response.status).toBe(403)
  expect(mint).not.toHaveBeenCalled()
})
