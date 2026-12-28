import { expect, test } from 'bun:test'
import { Hono } from 'hono'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { identity } from './record-api-identity.fixture.ts'
import { registerRecordSshHostRoutes, SSH_HOSTS_PAGE_SIZE } from './record-api-ssh-host.ts'

const contractRoutes = ['GET /v1/ssh/hosts', 'PUT /v1/ssh/hosts', 'DELETE /v1/ssh/hosts'] as const

const entry = {
  id: '01990000-0000-7000-8000-000000000101',
  spaceId: '01990000-0000-7000-8000-000000000001',
  machineId: '01990000-0000-7000-8000-000000000201',
  name: 'mac-studio',
  addresses: [{ network: 'tailscale', host: '100.64.0.1', port: 22 }],
  logins: [
    {
      kind: PLATFORM_SLUG,
      user: 'shmuel',
      default: true,
      allowedMachineIds: 'all' as const,
      approval: 'none' as const,
    },
  ],
  sshPublicKey: 'ssh-ed25519 QUFBQQ== machine',
  hostKey: 'ssh-ed25519 QkJCQg== host',
  tunnelPublicKeys: [],
  wakeProvider: null,
  signer: '_23456789012345678901-',
  signedAt: 100,
  signature: Buffer.alloc(64).toString('base64url'),
}

function appWith(
  dependencies: Parameters<typeof registerRecordSshHostRoutes>[1],
): Hono<{ Variables: { identity: typeof identity; destinationSpaceId?: string } }> {
  const app = new Hono<{ Variables: { identity: typeof identity; destinationSpaceId?: string } }>()
  app.use('*', async (context, next) => {
    context.set('identity', identity)
    await next()
  })
  registerRecordSshHostRoutes(app, dependencies, {
    scope: () => ({}),
    noSpace: () => new Response('no space', { status: 409 }),
  })
  return app
}

test('SSH host route contract is one capped cursor surface', () => {
  const app = appWith({ recordUrl: 'postgres://record' })
  expect(app.routes.map(({ method, path }) => `${method} ${path}`)).toEqual([
    'ALL /*',
    ...contractRoutes,
  ])
  expect(SSH_HOSTS_PAGE_SIZE).toBe(100)
})

test('list passes the authenticated identity, cap and cursor to the service', async () => {
  let received: Record<string, unknown> | undefined
  const app = appWith({
    recordUrl: 'postgres://record',
    listSshHosts: async (input) => {
      received = input
      return { hosts: [], nextCursor: null }
    },
  })
  const cursor = '01990000-0000-7000-8000-000000000101'
  expect((await app.request(`/v1/ssh/hosts?cursor=${cursor}`)).status).toBe(200)
  expect(received).toMatchObject({ identity, cursor, limit: 100 })
})

test('write validates every SSH-sensitive field before calling the service', async () => {
  let writes = 0
  const app = appWith({
    recordUrl: 'postgres://record',
    writeSshHost: async () => {
      writes += 1
    },
  })
  expect(
    (
      await app.request('/v1/ssh/hosts', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...entry, name: '-oProxyCommand=bad' }),
      })
    ).status,
  ).toBe(400)
  expect(
    (
      await app.request('/v1/ssh/hosts', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(entry),
      })
    ).status,
  ).toBe(200)
  expect(writes).toBe(1)
})
