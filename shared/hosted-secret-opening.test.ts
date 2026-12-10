import { expect, test } from 'bun:test'
import {
  decideHostedSpaceOpen,
  destinationHostedIdentity,
  HostedOpenError,
  hostedSecretIdentityKind,
} from './hosted-secret-opening.ts'

const space = '01990000-0000-7000-8000-000000000001'
const user = '01990000-0000-7000-8000-000000000002'
const membership = { spaceId: space, slug: 'alpha', permission: 'write' }
const machine = { userId: user, revokedAt: null }

test('an absent destination uses the active-space identity', () => {
  expect(hostedSecretIdentityKind(undefined, space)).toBe('active')
})

test('the pinned space destination uses the active-space identity', () => {
  expect(hostedSecretIdentityKind(space, space)).toBe('active')
})

test('a different destination uses the destination identity', () => {
  expect(hostedSecretIdentityKind('01990000-0000-7000-8000-000000000003', space)).toBe(
    'destination',
  )
})

test('destination-space opening requires a live machine key owned by the signed-in user', () => {
  expect(
    decideHostedSpaceOpen({
      destinationSpaceId: space,
      userId: user,
      machine,
    }),
  ).toEqual({ allowed: true, identity: { spaceId: space, userId: user } })
  expect(
    decideHostedSpaceOpen({
      destinationSpaceId: space,
      userId: user,
      machine: { ...machine, revokedAt: '2026-11-08T00:00:00.000Z' },
    }),
  ).toEqual({ allowed: false, reason: 'machine-not-trusted' })
})

test('a project destination never consults machine keys in another space', async () => {
  let listed = false
  const client = {
    whoami: async () => ({
      user: { id: user },
      activeSpaceId: '01990000-0000-7000-8000-000000000003',
      memberships: [
        {
          space_id: '01990000-0000-7000-8000-000000000003',
          slug: membership.slug,
          permission: membership.permission,
        },
      ],
    }),
    listMachineKeys: async () => {
      listed = true
      return []
    },
  } as never
  await expect(
    destinationHostedIdentity(
      client,
      {
        spaceId: space,
        machine: {
          keyId: 'machine',
          publicKey: new Uint8Array([1]),
          privateKey: new Uint8Array([2]),
        },
      },
      { spaceId: space, userId: user },
    ),
  ).rejects.toThrow('not a member')
  expect(listed).toBe(false)
})

test('a destination machine key owned by another user gives only the supported account switch', async () => {
  const keyId = 'machine-key'
  const client = {
    whoami: async () => ({
      user: { id: user },
      activeSpaceId: space,
      memberships: [
        {
          space_id: space,
          slug: membership.slug,
          permission: membership.permission,
        },
      ],
    }),
    listMachineKeys: async () => [
      { keyId, userId: 'other-user', revokedAt: null, publicKey: 'AQID' },
    ],
    readTrustLog: async () => [],
  } as never
  const refusal = await destinationHostedIdentity(
    client,
    {
      spaceId: space,
      machine: {
        keyId,
        publicKey: new Uint8Array([1, 2, 3]),
        privateKey: new Uint8Array([4, 5, 6]),
      },
    },
    { spaceId: space, userId: user },
  ).catch((error) => String(error))
  expect(refusal).toContain(
    "this machine's key in record space alpha belongs to another account; sign back in as that account. Using this machine under a different account is not supported yet.",
  )
  expect(refusal).not.toContain('machine config machine init')
  expect(refusal).not.toContain('machine config machine register')
  expect(refusal).not.toContain('machine config machine trust')
  expect(refusal).not.toContain(space)
})

test('a destination where this machine is not a recipient refuses with a typed missing-wrap error', async () => {
  const client = {
    whoami: async () => ({
      user: { id: user },
      activeSpaceId: space,
      memberships: [
        { space_id: space, slug: membership.slug, permission: membership.permission },
      ],
    }),
    listMachineKeys: async () => [],
    readTrustLog: async () => [],
  } as never
  const error = await destinationHostedIdentity(
    client,
    {
      spaceId: space,
      machine: {
        keyId: 'missing-machine',
        publicKey: new Uint8Array([1]),
        privateKey: new Uint8Array([2]),
      },
    },
    { spaceId: space, userId: user },
  ).catch((failure) => failure)
  expect(error).toBeInstanceOf(HostedOpenError)
  expect(error.reason).toBe('missing-wrap')
})
