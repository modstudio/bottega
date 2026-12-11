import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { ConfigClientError } from '../../../shared/config-client.ts'
import { HostedSecretError } from '../../../shared/hosted-secrets.ts'
import { configStoreFixture } from '../config-store/service.fixture.ts'
import {
  decideEffectiveEndpointApiKey,
  decideEndpointApiKey,
  effectiveEndpointApiKeyForRun,
  endpointApiKeyForProject,
  endpointApiKeyResolves,
  resolveEndpointApiKeyEnv,
} from './endpoint-api-key.ts'
import {
  decideSecretResolutionRetry,
  SECRET_RESOLUTION_MAX_ATTEMPTS,
} from './secret-resolution-retry.ts'

test('provider endpoint resolution wins over the legacy secret and records its payer', async () => {
  const project = { name: 'starship', recordId: crypto.randomUUID(), settings: {} }
  const config = configStoreFixture({
    preferences: [
      {
        projectId: null,
        provider: 'openrouter',
        name: null,
        type: 'api-key',
        mode: 'default',
        environment: 'local',
        payer: 'shared',
        binding: 'space',
      },
    ],
  })
  await config.store.setConfig({
    path: 'openrouter/api-key',
    type: 'api-key',
    value: 'personal-value',
    project: config.project,
    scope: 'personal',
  })
  const shared = await config.store.setConfig({
    path: 'openrouter/api-key',
    type: 'api-key',
    value: 'provider-value',
    project: config.project,
    scope: 'shared',
  })
  const endpoint = await endpointApiKeyForProject(
    { provider: 'openrouter', apiKeySecret: 'LEGACY_KEY' },
    project,
    {
      config: {
        read: (path, _input, selectors) => config.store.getConfig(path, config.project, selectors),
      },
    } as never,
  )
  expect(await endpoint.resolve()).toEqual({ OPENAI_API_KEY: 'provider-value' })
  expect(endpoint.credential).toEqual({
    credentialId: shared.id,
    payer: 'shared',
    binding: 'space',
  })
  expect(endpoint.key.secretName).toBeNull()
})

test('an agent config path resolves through the in-process config store', async () => {
  const config = configStoreFixture()
  await config.store.setConfig({
    path: 'agent/api-key',
    type: 'api-key',
    value: 'agent-value',
    project: config.project,
    scope: 'shared',
  })
  await expect(
    resolveEndpointApiKeyEnv({ apiKeySecret: 'agent/api-key' }, undefined, {
      config: {
        read: (path, _input, selectors) => config.store.getConfig(path, config.project, selectors),
      },
    }),
  ).resolves.toEqual({ OPENAI_API_KEY: 'agent-value' })
})

test('run endpoint resolution reads the key from the run project destination', async () => {
  const config = configStoreFixture()
  const otherProject = {
    id: crypto.randomUUID(),
    spaceId: 'other-space',
    destinationSpaceId: 'other-space',
  }
  const runProject = {
    id: crypto.randomUUID(),
    spaceId: 'run-space',
    destinationSpaceId: 'run-space',
  }
  await config.store.setConfig({
    path: 'agent/api-key',
    type: 'api-key',
    value: 'other-value',
    project: otherProject,
    scope: 'shared',
  })
  await config.store.setConfig({
    path: 'agent/api-key',
    type: 'api-key',
    value: 'run-value',
    project: runProject,
    scope: 'shared',
  })
  const projects = new Map([
    ['other', otherProject],
    ['starship', runProject],
  ])
  const endpoint = effectiveEndpointApiKeyForRun(
    { apiKeySecret: 'agent/api-key' },
    { name: 'starship', settings: {} },
    {
      config: {
        read: (path, input, selectors) =>
          config.store.getConfig(path, projects.get(input?.project ?? 'other')!, selectors),
      },
    },
  )

  await expect(endpoint.resolve()).resolves.toEqual({ OPENAI_API_KEY: 'run-value' })
})

test('a project substitutes only a matching named agent secret', () => {
  expect(
    decideEffectiveEndpointApiKey('BOTTEGA_OPENROUTER', {
      name: 'starship',
      settings: { agentKeys: { BOTTEGA_OPENROUTER: 'OPENROUTER_STARSHIP' } },
    }),
  ).toEqual({ secretName: 'OPENROUTER_STARSHIP', source: 'project', projectName: 'starship' })
  expect(
    decideEffectiveEndpointApiKey('BOTTEGA_OPENROUTER', {
      name: 'starship',
      settings: { agentKeys: {} },
    }),
  ).toEqual({ secretName: 'BOTTEGA_OPENROUTER', source: 'agent', projectName: null })
  expect(
    decideEffectiveEndpointApiKey(null, {
      name: 'starship',
      settings: { agentKeys: { UNUSED: 'PROJECT_KEY' } },
    }),
  ).toEqual({ secretName: null, source: 'agent', projectName: null })
})

test('run endpoint selection returns the effective row and its owning source', () => {
  const agent = { baseUrl: 'https://openrouter.ai/api/v1', apiKeySecret: 'BOTTEGA_OPENROUTER' }
  expect(
    effectiveEndpointApiKeyForRun(agent, {
      name: 'starship',
      settings: { agentKeys: { BOTTEGA_OPENROUTER: 'OPENROUTER_STARSHIP' } },
    }),
  ).toMatchObject({
    row: { apiKeySecret: 'OPENROUTER_STARSHIP' },
    key: { secretName: 'OPENROUTER_STARSHIP', source: 'project', projectName: 'starship' },
  })
  expect(effectiveEndpointApiKeyForRun(agent, { name: 'starship', settings: {} })).toMatchObject({
    row: { apiKeySecret: 'BOTTEGA_OPENROUTER' },
    key: { secretName: 'BOTTEGA_OPENROUTER', source: 'agent', projectName: null },
  })
  expect(effectiveEndpointApiKeyForRun(agent)).toMatchObject({
    row: { apiKeySecret: 'BOTTEGA_OPENROUTER' },
    key: { secretName: 'BOTTEGA_OPENROUTER', source: 'agent', projectName: null },
  })
})

test('endpoint key reporting distinguishes an absent secret from a store it could not check', async () => {
  expect(await endpointApiKeyResolves('project/key', undefined, async () => 'value')).toEqual({
    status: 'resolves',
  })
  expect(await endpointApiKeyResolves('project/key', undefined, async () => undefined)).toEqual({
    status: 'unresolved',
  })
  expect(
    await endpointApiKeyResolves('project/key', undefined, async () => {
      throw new HostedSecretError('PROJECT_KEY', 'machine-key-missing')
    }),
  ).toEqual({
    status: 'could-not-check',
    reason: `hosted secret PROJECT_KEY could not be opened: machine-key-missing\ncleared by: ${PLATFORM_SLUG} machine config machine init --space <slug>`,
  })
})

test('an endpoint without a secret reference keeps local authentication', () => {
  expect(decideEndpointApiKey({ baseUrl: 'http://127.0.0.1:8000/v1' }, undefined)).toEqual({
    ok: true,
    env: { OPENAI_API_KEY: 'local' },
  })
  expect(decideEndpointApiKey({}, undefined)).toEqual({ ok: true, env: {} })
})

test('a resolved named key becomes the endpoint key without exposing its name as an env key', () => {
  expect(
    decideEndpointApiKey(
      { baseUrl: 'https://example.test/v1', apiKeySecret: 'ENDPOINT_KEY' },
      'sealed-value',
    ),
  ).toEqual({ ok: true, env: { OPENAI_API_KEY: 'sealed-value' } })
})

test('an unresolved named key refuses with the setting command', async () => {
  await expect(
    resolveEndpointApiKeyEnv(
      { baseUrl: 'https://example.test/v1', apiKeySecret: 'MISSING_KEY' },
      async () => undefined,
    ),
  ).rejects.toThrow(
    `agent endpoint API key MISSING_KEY could not be resolved\ncleared by: ${PLATFORM_SLUG} config set <path>`,
  )
})

test('an unresolved project key refusal names the project and both secret names', async () => {
  await expect(
    resolveEndpointApiKeyEnv({ apiKeySecret: 'OPENROUTER_STARSHIP' }, async () => undefined, {
      projectSecret: { project: 'starship', agentSecret: 'BOTTEGA_OPENROUTER' },
    }),
  ).rejects.toThrow(
    `project starship maps agent secret BOTTEGA_OPENROUTER to project secret OPENROUTER_STARSHIP, but OPENROUTER_STARSHIP could not be resolved\ncleared by: ${PLATFORM_SLUG} config set <path>`,
  )
})

test('a sealed-store failure is not reported as an unset secret', async () => {
  await expect(
    resolveEndpointApiKeyEnv(
      { baseUrl: 'https://example.test/v1', apiKeySecret: 'SEALED_KEY' },
      async () => {
        throw new HostedSecretError('SEALED_KEY', 'machine-key-missing')
      },
    ),
  ).rejects.toThrow(
    `agent endpoint API key SEALED_KEY could not be resolved: hosted secret SEALED_KEY could not be opened: machine-key-missing\ncleared by: ${PLATFORM_SLUG} machine config machine init --space <slug>`,
  )
})

test('endpoint key retry policy retries only transient failures within the attempt bound', () => {
  expect(decideSecretResolutionRetry({ kind: 'hosted-failure' }, 1, 0.5)).toEqual({
    retry: true,
    delayMs: 2_000,
  })
  expect(decideSecretResolutionRetry({ kind: 'hosted-failure' }, 1, 0)).toEqual({
    retry: true,
    delayMs: 1_600,
  })
  expect(
    decideSecretResolutionRetry({ kind: 'config-client', reason: 'unreachable' }, 2, 0.5),
  ).toEqual({ retry: true, delayMs: 4_000 })
  expect(
    decideSecretResolutionRetry({ kind: 'config-client', reason: 'response', status: 429 }, 1, 0.5),
  ).toEqual({ retry: true, delayMs: 2_000 })
  expect(
    decideSecretResolutionRetry({ kind: 'config-client', reason: 'response', status: 503 }, 1, 0.5),
  ).toEqual({ retry: true, delayMs: 2_000 })
  expect(
    decideSecretResolutionRetry({ kind: 'config-client', reason: 'response', status: 403 }, 1, 0.5),
  ).toEqual({ retry: false, retriesExhausted: false })
  expect(
    decideSecretResolutionRetry({ kind: 'hosted-failure' }, SECRET_RESOLUTION_MAX_ATTEMPTS, 0.5),
  ).toEqual({ retry: false, retriesExhausted: true })
})

test('endpoint key resolution succeeds after one transient failure without a real wait', async () => {
  let attempts = 0
  const delays: number[] = []
  const env = await resolveEndpointApiKeyEnv(
    { baseUrl: 'https://example.test/v1', apiKeySecret: 'SEALED_KEY' },
    async () => {
      attempts += 1
      if (attempts === 1)
        throw new HostedSecretError('SEALED_KEY', 'hosted-failure', new Error('temporary'))
      return 'sealed-value'
    },
    {
      sleep: async (delayMs) => {
        delays.push(delayMs)
      },
      random: () => 0.5,
    },
  )

  expect(env).toEqual({ OPENAI_API_KEY: 'sealed-value' })
  expect(attempts).toBe(2)
  expect(delays).toEqual([2_000])
})

test('an exhausted transient refusal safely names its cause and retry remedy', async () => {
  const sensitiveMarker = 'SECRET_REQUEST_MARKER'
  const cause = new ConfigClientError('response', '/v1/config/secrets', 503)
  cause.message = sensitiveMarker
  const error = new HostedSecretError('SEALED_KEY', 'hosted-failure', cause)

  let refusal = ''
  let attempts = 0
  const delays: number[] = []
  const randomValues = [0, 1, 0, 1, 0]
  let randomIndex = 0
  try {
    await resolveEndpointApiKeyEnv(
      { baseUrl: 'https://example.test/v1', apiKeySecret: 'SEALED_KEY' },
      async () => {
        attempts += 1
        throw error
      },
      {
        sleep: async (delayMs) => {
          delays.push(delayMs)
        },
        random: () => randomValues[randomIndex++]!,
      },
    )
  } catch (caught) {
    refusal = String((caught as Error).message)
  }

  expect(refusal).toContain('cause: ConfigClientError')
  expect(refusal).toContain('status: 503')
  expect(refusal).toContain('reason: response')
  expect(refusal).toContain(`cleared by: ${PLATFORM_SLUG} run retry <run>`)
  expect(refusal).not.toContain(sensitiveMarker)
  expect(attempts).toBe(SECRET_RESOLUTION_MAX_ATTEMPTS)
  expect(delays).toEqual([1_600, 4_800, 6_400, 18_000, 12_000])
})

test('a wrapped 403 refuses immediately with the access remedy', async () => {
  let attempts = 0
  const error = new HostedSecretError(
    'SEALED_KEY',
    'hosted-failure',
    new ConfigClientError('response', '/v1/config/secrets/SEALED_KEY', 403),
  )

  await expect(
    resolveEndpointApiKeyEnv(
      { baseUrl: 'https://example.test/v1', apiKeySecret: 'SEALED_KEY' },
      async () => {
        attempts += 1
        throw error
      },
      { sleep: async () => expect.unreachable() },
    ),
  ).rejects.toThrow('cleared by: restore hosted secret access, then retry')
  expect(attempts).toBe(1)
})

test('a wrapped 503 retries and uses the caller supplied exhausted remedy', async () => {
  let attempts = 0
  const error = new HostedSecretError(
    'SEALED_KEY',
    'hosted-failure',
    new ConfigClientError('response', '/v1/config/secrets/SEALED_KEY', 503),
  )

  await expect(
    resolveEndpointApiKeyEnv(
      { baseUrl: 'https://example.test/v1', apiKeySecret: 'SEALED_KEY' },
      async () => {
        attempts += 1
        throw error
      },
      {
        sleep: async () => {},
        exhaustedRetryCommand: `${PLATFORM_SLUG} agent probe fixture`,
      },
    ),
  ).rejects.toThrow(`cleared by: ${PLATFORM_SLUG} agent probe fixture`)
  expect(attempts).toBe(SECRET_RESOLUTION_MAX_ATTEMPTS)
})
