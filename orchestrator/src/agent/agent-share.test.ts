import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { withRequestedSpace } from '../../../shared/command-space.ts'
import { recordSpaceMembershipRefusal } from '../../../shared/record-remedies.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import type { RecordApiClient } from '../record/record-api-client.ts'
import { registerRecordRequestSpace } from '../record/record-api-request-space.ts'
import type { RecordIdentity } from '../record/record-auth.ts'
import type { RecordSpaceAgent } from '../record/record-space-agents.ts'
import { agentCommand, agentsCommand } from './agent-commands.ts'
import { type AgentRow, addAgent, removeAgent } from './agent-registry.ts'
import {
  listSharedAgents,
  shareAgent,
  shareAllAgents,
  sharedAgentDeclaration,
  unshareAgent,
} from './agent-share.ts'

const hostedSpaceId = '01990000-0000-7000-8000-000000000248'
const originalRecordApiUrl = process.env.BOTTEGA_RECORD_API_URL

afterEach(() => {
  if (originalRecordApiUrl === undefined) delete process.env.BOTTEGA_RECORD_API_URL
  else process.env.BOTTEGA_RECORD_API_URL = originalRecordApiUrl
})

function spaceAgentClient(removed: boolean): RecordApiClient {
  return {
    whoami: async () => ({
      personalSpaceId: null,
      memberships: [{ space_id: hostedSpaceId, slug: 'shared-agents', permission: 'write' }],
    }),
    deleteSpaceAgent: async () => ({ removed }),
  } as unknown as RecordApiClient
}

async function withHostedRecord<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env.BOTTEGA_RECORD_API_URL
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  try {
    return await run()
  } finally {
    if (previous === undefined) delete process.env.BOTTEGA_RECORD_API_URL
    else process.env.BOTTEGA_RECORD_API_URL = previous
  }
}

test('shared declaration carries declared enablement but no probe state', () => {
  const declaration = sharedAgentDeclaration({
    name: 'codex',
    harness: 'codex',
    backend: 'vendor',
    model: 'gpt-6.2-sol',
    base_url: null,
    api_key_secret: 'OPENAI_API_KEY',
    provider: 'openai',
    request_settings: '{"reasoning":"high"}',
    transport: 'cli',
    caps: '{"readsRepo":true,"contextTokens":200000}',
    billing: 'subscription',
    operated_by: 'vendor',
    enabled: 0,
    disabled_reason: 'machine-only',
    probed_at: '2026-11-23T00:00:00Z',
    probe_result: '{"ok":true,"contextSource":"declared"}',
    jobs: '["implement"]',
    preferred_jobs: '["implement"]',
    max_concurrent: 2,
    route_metered: 0,
    trains_on_inputs: 0,
    second_only: 0,
  } satisfies AgentRow)
  expect(declaration).toEqual({
    name: 'codex',
    harness: 'codex',
    backend: 'vendor',
    model: 'gpt-6.2-sol',
    baseUrl: null,
    apiKeySecret: 'OPENAI_API_KEY',
    provider: 'openai',
    requestSettings: { reasoning: 'high' },
    transport: 'cli',
    billing: 'subscription',
    operatedBy: 'vendor',
    jobs: ['implement'],
    preferredJobs: ['implement'],
    maxConcurrent: 2,
    contextTokens: 200000,
    routeMetered: false,
    trainsOnInputs: false,
    secondOnly: false,
    enabled: false,
    disabledReason: 'machine-only',
  })
  expect(declaration).not.toHaveProperty('caps')
  expect(declaration).not.toHaveProperty('probeResult')
})

test('shared declaration omits a window discovered by the harness', () => {
  const declaration = sharedAgentDeclaration({
    name: 'local',
    harness: 'goose',
    backend: 'vllm',
    model: 'fixture',
    base_url: 'http://127.0.0.1:8000/v1',
    api_key_secret: null,
    provider: null,
    request_settings: null,
    transport: 'acp',
    caps: '{"contextTokens":131072}',
    billing: 'none',
    operated_by: 'self',
    enabled: 1,
    disabled_reason: null,
    probed_at: '2026-11-23T00:00:00Z',
    probe_result: '{"ok":true,"contextTokens":131072,"contextSource":"harness"}',
    jobs: null,
    preferred_jobs: null,
    max_concurrent: null,
    route_metered: 0,
    trains_on_inputs: 0,
    second_only: 0,
  })

  expect(declaration).not.toHaveProperty('contextTokens')
})

test('shared declaration carries a marker-declared window despite a harness probe', () => {
  const declaration = sharedAgentDeclaration({
    name: 'marked',
    harness: 'codex',
    backend: 'vendor',
    model: 'fixture',
    base_url: 'https://example.test/v1',
    api_key_secret: null,
    provider: null,
    request_settings: null,
    transport: 'cli',
    caps: '{"contextTokens":200000,"contextDeclared":true}',
    billing: 'subscription',
    operated_by: 'vendor',
    enabled: 1,
    disabled_reason: null,
    probed_at: '2026-11-23T00:00:00Z',
    probe_result: '{"ok":true,"contextSource":"harness"}',
    jobs: null,
    preferred_jobs: null,
    max_concurrent: null,
    route_metered: 0,
    trains_on_inputs: 0,
    second_only: 0,
  })

  expect(declaration.contextTokens).toBe(200_000)
})

test('share refusal names an unknown local agent and the listing remedy', async () => {
  await withHostedRecord(async () => {
    await expect(
      shareAgent('not-a-local-agent', 'shared-agents', spaceAgentClient(true)),
    ).rejects.toThrow(
      `unknown local agent "not-a-local-agent"; run \`${PLATFORM_SLUG} agent list\` to list local agents`,
    )
  })
})

test('share all continues after a failed declaration and reports every local row', async () => {
  await withHostedRecord(async () => {
    const client = {
      whoami: async () => ({ personalSpaceId: null, memberships: [] }),
      upsertSpaceAgent: async (declaration: { name: string }) => {
        if (declaration.name === 'codex') throw new Error('record unavailable for codex')
        return declaration
      },
    } as unknown as RecordApiClient
    const results = await shareAllAgents('shared-agents', client)

    expect(results.find(({ name }) => name === 'codex')).toEqual({
      name: 'codex',
      error: 'record unavailable for codex',
    })
    expect(results.some((result) => result.declaration !== undefined)).toBe(true)
  })
})

test('share all skips self-operated rows while sharing vendor-operated rows', async () => {
  const selfOperatedName = 'self-operated-share-fixture'
  addAgent(selfOperatedName, {
    harness: 'goose',
    backend: 'vllm',
    model: 'fixture/model',
    baseUrl: 'http://127.0.0.1:9001/v1',
  })
  try {
    await withHostedRecord(async () => {
      const upserted: string[] = []
      const client = {
        whoami: async () => ({ personalSpaceId: null, memberships: [] }),
        upsertSpaceAgent: async (declaration: RecordSpaceAgent) => {
          upserted.push(declaration.name)
          return declaration
        },
      } as unknown as RecordApiClient

      const results = await shareAllAgents('shared-agents', client)

      expect(upserted).toContain('codex')
      expect(upserted).not.toContain(selfOperatedName)
      expect(results.find(({ name }) => name === selfOperatedName)).toEqual({
        name: selfOperatedName,
        skipped: 'self-operated: its endpoint belongs to this machine',
      })
    })
  } finally {
    removeAgent(selfOperatedName)
  }
})

test('unshare withdraws a declaration without requiring a local agent row', async () => {
  await withHostedRecord(async () => {
    await expect(
      unshareAgent('not-a-local-agent', 'shared-agents', spaceAgentClient(true)),
    ).resolves.toBeUndefined()
  })
})

test('unshare refusal names the space, agent, and restoration remedy', async () => {
  await withHostedRecord(async () => {
    await expect(
      unshareAgent('not-a-local-agent', 'shared-agents', spaceAgentClient(false)),
    ).rejects.toThrow(
      `agent "not-a-local-agent" is not declared in space "shared-agents"; run \`${PLATFORM_SLUG} agent share 'not-a-local-agent' --space 'shared-agents'\` to declare it, or the declaration may already be absent`,
    )
  })
})

test('space-agent route refuses a non-member space with the membership remedy', async () => {
  const app = new Hono<{
    Variables: { identity: RecordIdentity; destinationSpaceId?: string }
  }>()
  app.use('/v1/*', async (context, next) => {
    context.set('identity', {
      user: { id: 'user-a', email: 'a@example.test' },
      activeSpaceId: hostedSpaceId,
      personalSpaceId: null,
      memberships: [
        {
          space_id: hostedSpaceId,
          name: 'Shared Agents',
          slug: 'shared-agents',
          role: 'member',
          permission: 'write',
        },
      ],
    })
    return next()
  })
  registerRecordRequestSpace(app)
  app.put('/v1/space-agents', (context) => context.json({ ok: true }))

  const response = await app.request('/v1/space-agents', {
    method: 'PUT',
    headers: { 'x-record-space': 'outside-space' },
  })
  expect(response.status).toBe(403)
  expect(await response.json()).toEqual({
    error: 'signed-in user is not a member of record space outside-space',
    remedy: recordSpaceMembershipRefusal('outside-space'),
  })
})

describe('on a local-only install', () => {
  beforeEach(() => {
    delete process.env.BOTTEGA_RECORD_API_URL
  })

  test('share, unshare, and list refuse with the hosted-record remedy', async () => {
    const client = spaceAgentClient(true)

    await expect(shareAgent('not-a-local-agent', 'shared-agents', client)).rejects.toThrow(
      `no hosted record is configured for this install; run \`${PLATFORM_SLUG} record use <address>\` before running \`${PLATFORM_SLUG} agent share\``,
    )
    await expect(unshareAgent('not-a-local-agent', 'shared-agents', client)).rejects.toThrow(
      `no hosted record is configured for this install; run \`${PLATFORM_SLUG} record use <address>\` before running \`${PLATFORM_SLUG} agent unshare\``,
    )
    await expect(listSharedAgents('shared-agents', client)).rejects.toThrow(
      `no hosted record is configured for this install; run \`${PLATFORM_SLUG} record use <address>\` before running \`${PLATFORM_SLUG} agent list\``,
    )
  })

  test('a typed agent command on a local install names how to configure the record', async () => {
    const presentation = { log: () => {}, setExitCode: () => {} }
    await expect(
      withRequestedSpace('shared-agents', () =>
        agentCommand(['agent', 'share', 'codex'], presentation),
      ),
    ).rejects.toThrow(`run \`${PLATFORM_SLUG} record use <address>\``)
  })
})

test.each(['share', 'share-all', 'unshare', 'list'] as const)(
  'agent %s addresses the typed non-active space',
  async (verb) =>
    withHostedRecord(async () => {
      const fixture = createMemoryRecordApiClient()
      const identity = await fixture.whoami()
      const home = '01990000-0000-7000-8000-000000000249'
      const destinations: (string | undefined)[] = []
      installRecordApiClient({
        ...fixture,
        async whoami() {
          return {
            ...identity,
            activeSpaceId: home,
            memberships: [
              { space_id: home, slug: 'home', permission: 'write' },
              { space_id: hostedSpaceId, slug: 'shared-agents', permission: 'write' },
            ],
          }
        },
        async upsertSpaceAgent(declaration, target) {
          destinations.push(target?.destinationSpaceId)
          return {
            ...declaration,
            contextTokens: null,
            enabled: true,
            disabledReason: null,
            secondOnly: false,
          }
        },
        async deleteSpaceAgent(_name, target) {
          destinations.push(target?.destinationSpaceId)
          return { removed: true }
        },
        async listSpaceAgents(target) {
          destinations.push(target?.destinationSpaceId)
          return []
        },
      })
      const output: string[] = []
      const presentation = { log: (line: string) => output.push(line), setExitCode: () => {} }
      try {
        await withRequestedSpace('shared-agents', () =>
          verb === 'list'
            ? agentsCommand(true, presentation, 'shared-agents')
            : agentCommand(
                verb === 'share-all' ? ['agent', 'share', '--all'] : ['agent', verb, 'codex'],
                presentation,
              ),
        )
        expect(destinations.length).toBeGreaterThan(0)
        expect(new Set(destinations)).toEqual(new Set([hostedSpaceId]))
      } finally {
        installRecordApiClient(null)
      }
    }),
)
