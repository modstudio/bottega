import { expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { db, writableDb } from '../database/db.ts'
import type { RecordSpaceAgent } from '../record/record-space-agents.ts'
import { missingDeclaration } from '../setup/setup-agent-declarations.ts'
import {
  type AgentTransport,
  registerTransport,
  type TransportResult,
  type TransportStartOpts,
} from '../transport/transport.ts'
import { registerCliTransport } from '../transport/transport-cli.ts'
import { EMPTY_VENDOR_USAGE } from '../transport/vendor-usage.ts'
import {
  carryRegistrationProbeAudit,
  probeAgent,
  recordAgentProbe,
  recordSuccessfulRegistrationProbe,
  registrationProbeCacheReusable,
  registrationProbeNeedsMcp,
  registrationProbeRequirements,
} from './agent-probe.ts'
import {
  type AgentRow,
  addAgent,
  agentRows,
  type RegistrationProbeResult,
  setAgent,
} from './agent-registry.ts'

function passingCliTransport(): AgentTransport {
  return {
    name: 'cli',
    canInjectMidTurn: false,
    configuredAsk: () => null,
    async start(opts: TransportStartOpts) {
      if (opts.prompt.includes('$BOTTEGA_SCRATCH/reply.json'))
        writeFileSync(join(opts.env.BOTTEGA_SCRATCH!, 'reply.json'), '{"status":"ok"}')
      const result: TransportResult = {
        output: 'ok',
        stdout: '',
        stderr: '',
        raw: '',
        parsed: { text: 'ok', tokens: null, costUsd: null },
        tokens: null,
        costUsd: null,
        vendorUsage: EMPTY_VENDOR_USAGE,
        sessionId: null,
        stopReason: 'end_turn',
        error: null,
        exitCode: 0,
        pid: null,
        events: [],
        asking: false,
        failureKind: null,
        status: 'ok',
        questions: [],
      }
      return {
        pid: null,
        kill() {},
        prompt: async () => {},
        async *events() {},
        cancel: async () => {},
        collect: async () => result,
      }
    },
    prompt: (turn, text) => turn.prompt(text),
    events: (turn) => turn.events(),
    cancel: (turn) => turn.cancel(),
    resume: async () => {
      throw new Error('CLI registration probe does not resume')
    },
  }
}

test('a file-question registration probe always requires the reply file but not native schema', () => {
  expect(registrationProbeRequirements(['file-question'])).toEqual({
    tool: true,
    schema: false,
    mcp: false,
    resumable: false,
    file: true,
  })
})

test('the registration probe verifies MCP for goose and for any job that asks for it', () => {
  // A goose ACP worker carries project servers in its session, so it is probed.
  expect(registrationProbeNeedsMcp(false, true, 'goose')).toBe(true)
  // Another harness whose declared jobs never asked for MCP keeps the skip.
  expect(registrationProbeNeedsMcp(false, true, 'codex')).toBe(false)
  // A declared job that asks for MCP is verified on every harness.
  expect(registrationProbeNeedsMcp(true, true, 'codex')).toBe(true)
  // No declared jobs means every capability is verified.
  expect(registrationProbeNeedsMcp(false, false, 'codex')).toBe(true)
})

function result(
  writing: boolean | null,
  resuming: boolean | null = writing,
  compacts: boolean | null = true,
): RegistrationProbeResult {
  return {
    harness: 'goose',
    ok: true,
    reply: { ok: true, output: 'ok' },
    tool: { ok: true, output: 'ok', toolEvents: 1, statuses: ['completed'] },
    schema: { ok: true, output: 'ok' },
    file: { ok: true, output: '{"status":"ok"}' },
    mcp: { verifiable: true, output: 'ok' },
    compaction: { ok: compacts, output: compacts ? 'continued' : 'compaction refused' },
    writing: { ok: writing, output: writing ? 'created' : 'not created' },
    resuming: { ok: resuming, output: resuming ? 'recalled token' : 'did not recall token' },
    contextTokens: null,
    contextSource: null,
  }
}

test('a registration probe keeps an allowed capacity-loss audit', () => {
  const capacityLossAllowed = {
    jobs: ['review-lens'],
    at: '2026-11-08T12:00:00.000Z',
  }
  const reprobed = carryRegistrationProbeAudit({ capacityLossAllowed }, result(true))

  expect(reprobed.capacityLossAllowed).toEqual(capacityLossAllowed)
})

function registered(name: string): AgentRow {
  addAgent(name, { harness: 'goose', backend: 'vendor', model: 'fixture' })
  return agentRows().find((row) => row.name === name)!
}

test('a passing writing observation sets writesRepo and a failing one leaves it false', () => {
  registered('writing-capability-fixture')
  recordAgentProbe('writing-capability-fixture', result(true))
  expect(JSON.parse(registeredCaps('writing-capability-fixture')).writesRepo).toBe(true)

  recordAgentProbe('writing-capability-fixture', result(false))
  expect(JSON.parse(registeredCaps('writing-capability-fixture'))).toMatchObject({
    readsRepo: true,
    schema: true,
    writesRepo: false,
  })
})

test('a Goose compaction observation is stored in caps without changing probe eligibility', () => {
  registered('compaction-capability-fixture')
  recordAgentProbe('compaction-capability-fixture', result(true, true, false))
  expect(JSON.parse(registeredCaps('compaction-capability-fixture')).compacts).toBe(false)
  expect(
    registrationProbeCacheReusable('acp', result(true, true, false), true, false, true, true),
  ).toBe(true)
})

test('a pre-capability Goose probe is not reused until compaction has been observed', () => {
  const { compaction: _compaction, ...previous } = result(true)
  expect(
    registrationProbeCacheReusable(
      'acp',
      previous as RegistrationProbeResult,
      true,
      false,
      true,
      true,
    ),
  ).toBe(false)
})

test('an unestablished Goose compaction observation is not cacheable and is not stored in caps', () => {
  registered('unestablished-compaction-capability-fixture')
  const probe = result(true, true, null)
  recordAgentProbe('unestablished-compaction-capability-fixture', probe)
  expect(
    JSON.parse(registeredCaps('unestablished-compaction-capability-fixture')),
  ).not.toHaveProperty('compacts')
  expect(registrationProbeCacheReusable('acp', probe, true, false, true, true)).toBe(false)
})

test('an observed ACP resume result sets or clears resumable', () => {
  registered('resume-capability-fixture')
  recordAgentProbe('resume-capability-fixture', result(true, true))
  expect(JSON.parse(registeredCaps('resume-capability-fixture')).resumable).toBe(true)

  recordAgentProbe('resume-capability-fixture', result(true, false))
  expect(JSON.parse(registeredCaps('resume-capability-fixture')).resumable).toBe(false)
})

test('a CLI probe with no writing observation preserves an existing writing capability', () => {
  addAgent('cli-writing-capability-fixture', {
    harness: 'codex',
    backend: 'vendor',
    model: 'fixture',
  })
  const caps = JSON.parse(registeredCaps('cli-writing-capability-fixture'))
  writableDb()
    .query('UPDATE agent SET caps=? WHERE name=?')
    .run(JSON.stringify({ ...caps, writesRepo: true }), 'cli-writing-capability-fixture')
  writableDb()
    .query('UPDATE agent SET caps=? WHERE name=?')
    .run(
      JSON.stringify({ ...caps, writesRepo: true, resumable: true }),
      'cli-writing-capability-fixture',
    )
  recordAgentProbe('cli-writing-capability-fixture', result(null, null))
  expect(JSON.parse(registeredCaps('cli-writing-capability-fixture'))).toMatchObject({
    writesRepo: true,
    resumable: true,
  })
})

test.each([
  { backend: 'vendor', transport: 'cli', declared: true },
  { backend: 'vllm', transport: 'cli', declared: false },
  { backend: 'vendor', transport: 'acp', declared: false },
] as const)(
  'a probe of an erased codex $backend $transport row leaves declared abilities $declared',
  ({ backend, transport, declared }) => {
    const name = `erased-${backend}-${transport}-fixture`
    addAgent(name, { harness: 'codex', backend, transport, model: 'fixture' })
    recordAgentProbe(name, result(null, null))
    expect(JSON.parse(registeredCaps(name))).toMatchObject({
      writesRepo: declared,
      resumable: declared,
    })
  },
)

test('cache reuse requires observed ACP capabilities only when the declared jobs need them', () => {
  const previous = result(null)
  expect(registrationProbeCacheReusable('acp', previous, true, true, false)).toBe(false)
  expect(registrationProbeCacheReusable('cli', previous, true, true, false)).toBe(true)
  const failedResume = result(true, false)
  expect(registrationProbeCacheReusable('acp', failedResume, true, false, false)).toBe(true)
})

test('a cached probe that skipped the MCP turn is not reused once that turn is required', () => {
  const skipped = {
    ...result(true),
    mcp: { verifiable: null, output: 'skipped: not required for declared jobs' },
  }
  // A goose row whose declared jobs never asked for MCP still requires the turn.
  const gooseNeedsMcp = registrationProbeNeedsMcp(false, true, 'goose')
  expect(gooseNeedsMcp).toBe(true)
  expect(registrationProbeCacheReusable('acp', skipped, true, false, gooseNeedsMcp)).toBe(false)
  // A harness whose declared jobs keep the skip still reuses the cached row.
  expect(registrationProbeCacheReusable('acp', skipped, true, false, false)).toBe(true)
  // A failed MCP handshake is not an answer, so it is re-probed.
  const failedMcp = { ...result(true), mcp: { verifiable: false, output: 'handshake failed' } }
  expect(registrationProbeCacheReusable('acp', failedMcp, true, false, true)).toBe(false)
  // A stored passing MCP verdict is an answer, so it is reusable.
  expect(registrationProbeCacheReusable('acp', result(true), true, false, true)).toBe(true)
})

test('a provider agent refuses an unregistered probe cwd before returning a cached pass', async () => {
  addAgent('cached-provider-probe-fixture', {
    harness: 'goose',
    backend: 'vendor',
    model: 'fixture',
    provider: 'openrouter',
  })
  recordAgentProbe('cached-provider-probe-fixture', result(true))

  await expect(
    probeAgent('cached-provider-probe-fixture', {
      environment: {},
      cwd: '/tmp/not-a-registered-project',
    }),
  ).rejects.toThrow('provider-backed agent requires a registered project')
})

test('an adopted vendor declaration passes the probe window clause with its declared window', async () => {
  const name = 'adopted-vendor-window-fixture'
  const declaration = {
    name,
    harness: 'codex',
    backend: 'vendor',
    model: 'fixture',
    baseUrl: 'https://vendor.example.test/v1',
    transport: 'cli',
    provider: null,
    apiKeySecret: null,
    requestSettings: null,
    jobs: [],
    preferredJobs: null,
    maxConcurrent: null,
    contextTokens: 200_000,
    routeMetered: false,
    trainsOnInputs: false,
    secondOnly: false,
    operatedBy: 'vendor',
    billing: 'subscription',
    enabled: true,
    disabledReason: null,
  } satisfies RecordSpaceAgent
  const decision = missingDeclaration(declaration, undefined)
  expect(decision.kind).toBe('register')
  if (decision.kind !== 'register') throw new Error('expected a registration')
  addAgent(decision.registration.name, decision.registration.mutation)

  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => new Response('', { status: 503 })) as unknown as typeof fetch
  registerTransport('cli', () => passingCliTransport())
  try {
    const result = await probeAgent(name, { environment: {}, path: process.env.PATH })
    expect(result).toMatchObject({
      ok: true,
      contextTokens: 200_000,
      contextSource: 'declared',
    })
  } finally {
    globalThis.fetch = originalFetch
    registerCliTransport()
  }
})

test('changing an agent identity resets a probed writing capability', () => {
  registered('writing-identity-fixture')
  recordAgentProbe('writing-identity-fixture', result(true))
  setAgent('writing-identity-fixture', { model: 'changed-fixture' })
  expect(JSON.parse(registeredCaps('writing-identity-fixture')).writesRepo).toBe(false)
})

test('a successful registration probe enqueues its terminal run record', () => {
  registered('successful-probe-outbox-fixture')
  recordSuccessfulRegistrationProbe('successful-probe-outbox-fixture')

  const rows = db()
    .query<{ payload: string }, []>(
      `SELECT outbox.payload FROM outbox
       JOIN run ON run.record_id=outbox.row_id
       WHERE outbox.kind='run' AND run.agent='successful-probe-outbox-fixture'`,
    )
    .all()
  expect(rows).toHaveLength(1)
  expect(JSON.parse(rows[0]!.payload)).toMatchObject({
    agent: 'successful-probe-outbox-fixture',
    job: 'agent-probe',
    status: 'ok',
  })
})

function registeredCaps(name: string): string {
  return (db().query('SELECT caps FROM agent WHERE name=?').get(name) as { caps: string }).caps
}
