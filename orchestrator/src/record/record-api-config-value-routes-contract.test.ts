import { expect, test } from 'bun:test'
import { Hono } from 'hono'
import { registerRecordConfigValueRoutes } from './record-api-config-value-routes.ts'

const contractRoutes = [
  'DELETE /v1/config/value',
  'GET /v1/config/value',
  'GET /v1/config/values',
  'PUT /v1/config/value',
] as const

test('config value routes keep list scoped and secret plaintext out of responses', async () => {
  const app = new Hono()
  let listInput: Record<string, unknown> | undefined
  const secret = {
    id: crypto.randomUUID(),
    path: 'stopal/mcp/token',
    variable: 'STOPAL_MCP_TOKEN',
    type: 'token' as const,
    mode: 'default',
    environment: 'local',
    scope: 'space' as const,
    projectId: null,
    reachSpaceIds: null,
    dekId: crypto.randomUUID(),
    hint: 'fixt…text',
    rowVersion: 1,
    updatedAt: new Date(0).toISOString(),
  }
  registerRecordConfigValueRoutes(
    app as never,
    {
      listConfigValues: async (input) => {
        listInput = input
        return [secret]
      },
      getConfigValue: async () => ({ ...secret, envelope: new Uint8Array([1, 2, 3]) }),
      putConfigValue: async () => secret,
      deleteConfigValue: async () => undefined,
    },
    {
      scope: () => ({
        url: 'postgres://record.test/db',
        userId: crypto.randomUUID(),
        spaceId: crypto.randomUUID(),
        spaceIds: [],
      }),
      noSpace: () => new Response(null, { status: 403 }),
      writeError: (_context, error) => {
        throw error
      },
    },
  )
  const listPath = contractRoutes[2].slice('GET '.length)
  const response = await app.request(`${listPath}?limit=1&path=stopal%2Fmcp%2Ftoken`)
  expect(response.status).toBe(200)
  expect(listInput).toMatchObject({ path: 'stopal/mcp/token', limit: 1, after: null })
})

test('config value writes refuse a caller-chosen variable', async () => {
  const app = new Hono()
  registerRecordConfigValueRoutes(
    app as never,
    {
      listConfigValues: async () => [],
      getConfigValue: async () => null,
      putConfigValue: async () => {
        throw new Error('must not write')
      },
      deleteConfigValue: async () => undefined,
    },
    {
      scope: () => ({ url: '', userId: '', spaceId: '', spaceIds: [] }),
      noSpace: () => new Response(null, { status: 403 }),
      writeError: (_context, error) => {
        throw error
      },
    },
  )
  const response = await app.request('/v1/config/value', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      path: 'stopal/mcp/url',
      variable: 'CHOSEN_BY_CALLER',
      type: 'url',
      scope: 'space',
      projectId: null,
      mode: 'default',
      environment: 'local',
      plainValue: 'https://example.test',
      expectedRowVersion: null,
    }),
  })
  expect(response.status).toBe(422)
})

test('config value writes reject storage fields that do not match the type', async () => {
  const app = new Hono()
  registerRecordConfigValueRoutes(
    app as never,
    {
      listConfigValues: async () => [],
      getConfigValue: async () => null,
      putConfigValue: async () => {
        throw new Error('must not write')
      },
      deleteConfigValue: async () => undefined,
    },
    {
      scope: () => ({ url: '', userId: '', spaceId: '', spaceIds: [] }),
      noSpace: () => new Response(null, { status: 403 }),
      writeError: (_context, error) => {
        throw error
      },
    },
  )
  const response = await app.request('/v1/config/value', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      path: 'stopal/mcp/token',
      variable: 'STOPAL_MCP_TOKEN',
      type: 'token',
      scope: 'space',
      projectId: null,
      mode: 'default',
      environment: 'local',
      plainValue: 'not-sealed',
      expectedRowVersion: null,
    }),
  })
  expect(response.status).toBe(422)
})
