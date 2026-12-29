import { afterEach, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { installResolvedOverrideRequest } from '../../test/override-install.ts'
import { db } from '../database/db.ts'
import { JOBS } from '../jobs/jobs.ts'
import type { RecordSpaceAgent } from '../record/record-space-agents.ts'
import { installOverrideRequest } from '../refusal-override/refusal-override-pass.ts'
import { candidates, pick } from '../route/route.ts'
import {
  agentCommand,
  agentReadinessPresentation,
  agentsCommand,
  spaceAgentPresentation,
} from './agent-commands.ts'
import { refreshAgents, removeAgent } from './agent-registry.ts'

afterEach(() => installOverrideRequest(null))

test('agent presentation distinguishes installation, probe, disabled, and ready states', () => {
  const fixed = [
    {
      name: 'missing',
      enabled: true,
      disabledReason: null,
      executableFound: false,
      probedAt: null,
      available: false,
      unavailableReason: 'not installed',
    },
    {
      name: 'newcomer',
      enabled: true,
      disabledReason: null,
      executableFound: true,
      probedAt: null,
      available: true,
      unavailableReason: null,
    },
    {
      name: 'retired',
      enabled: false,
      disabledReason: 'retired after replacement',
      executableFound: true,
      probedAt: '2026-10-05T00:00:00.000Z',
      available: false,
      unavailableReason: 'disabled — retired after replacement',
    },
    {
      name: 'unchecked',
      enabled: true,
      disabledReason: null,
      executableFound: true,
      probedAt: '2026-10-05T00:00:00.000Z',
      available: true,
      unavailableReason: null,
      probeBudgetKind: 'unknown' as const,
    },
    {
      name: 'usable',
      enabled: true,
      disabledReason: null,
      executableFound: true,
      probedAt: '2026-10-05T00:00:00.000Z',
      available: true,
      unavailableReason: null,
    },
  ]

  expect(fixed.map(agentReadinessPresentation)).toEqual([
    'not installed',
    `installed but not probed — ${PLATFORM_SLUG} agent probe newcomer`,
    'disabled — retired after replacement',
    'OpenRouter key budget not verified',
    'ready',
  ])
})

test('space agent JSON presentation emits the declaration array', () => {
  const declaration = {
    name: 'worker',
    harness: 'goose',
    backend: 'vendor',
    model: 'model',
    baseUrl: null,
    transport: 'acp',
    provider: null,
    apiKeySecret: null,
    requestSettings: null,
    jobs: null,
    preferredJobs: null,
    maxConcurrent: null,
    contextTokens: null,
    routeMetered: false,
    trainsOnInputs: false,
    secondOnly: false,
    operatedBy: 'vendor',
    billing: 'api',
    enabled: false,
    disabledReason: 'retired',
  } satisfies RecordSpaceAgent

  expect(spaceAgentPresentation('team', [declaration], true)).toEqual([
    JSON.stringify([declaration]),
  ])
})

test('agent presentation reports an unverified stored OpenRouter budget', async () => {
  const original = db()
    .query("SELECT probed_at,probe_result FROM agent WHERE name='codex'")
    .get() as { probed_at: string | null; probe_result: string | null }
  const probeResult = original.probe_result ? JSON.parse(original.probe_result) : {}
  const output: string[] = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (async () => new Response('', { status: 503 })) as unknown as typeof fetch
  try {
    db()
      .query("UPDATE agent SET probed_at=?,probe_result=? WHERE name='codex'")
      .run(
        '2026-10-05T00:00:00.000Z',
        JSON.stringify({
          ...probeResult,
          budget: { kind: 'unknown', detail: 'OpenRouter key budget not verified' },
        }),
      )
    refreshAgents()

    await agentsCommand(false, { log: (value) => output.push(value), setExitCode: () => {} })

    expect(output.find((line) => line.startsWith('codex'))).toContain(
      'OpenRouter key budget not verified',
    )
  } finally {
    globalThis.fetch = realFetch
    db()
      .query("UPDATE agent SET probed_at=?,probe_result=? WHERE name='codex'")
      .run(original.probed_at, original.probe_result)
    refreshAgents()
  }
})

test('agent command refuses verbs outside its declared dispatch list', async () => {
  await expect(
    agentCommand(['agent', 'rename', 'example'], { log: () => {}, setExitCode: () => {} }),
  ).rejects.toThrow('unknown agent command "rename"; valid commands: add, set, remove, probe, show')
})

test('every named agent verb refuses a missing name with its usage', async () => {
  for (const verb of ['add', 'set', 'remove', 'probe', 'show']) {
    await expect(
      agentCommand(['agent', verb], { log: () => {}, setExitCode: () => {} }),
    ).rejects.toThrow(
      `an agent name is required\nusage: ${PLATFORM_SLUG} agent ${verb} <name> [options]`,
    )
  }
})

test('agent set refuses capacity loss and records an allowed override', async () => {
  db()
    .query("UPDATE agent SET enabled=0,disabled_reason='capacity loss fixture' WHERE name<>'codex'")
    .run()
  refreshAgents()
  const current = db().query("SELECT model FROM agent WHERE name='codex'").get() as {
    model: string
  }
  const eligibleJobs = Object.keys(JOBS).filter((job) =>
    candidates(job).some((candidate) => candidate.agent === 'codex' && candidate.eligible),
  )
  expect(eligibleJobs.length).toBeGreaterThan(0)

  await expect(
    agentCommand(['agent', 'set', 'codex', '--model', 'replacement-model'], {
      log: () => {},
      setExitCode: () => {},
    }),
  ).rejects.toThrow(
    `it would leave these jobs with no agent eligible for automatic routing: ${eligibleJobs.join(', ')}`,
  )
  expect(db().query("SELECT model FROM agent WHERE name='codex'").get()).toEqual(current)

  installResolvedOverrideRequest({
    code: 'agent.capacity-loss',
    reason: 'fixture',
    type: 'bypass',
    rulingId: null,
  })
  await expect(
    agentCommand(['agent', 'set', 'codex', '--model', 'replacement-model'], {
      log: () => {},
      setExitCode: () => {},
    }),
  ).rejects.toThrow('refusal: refusal-override.agent-refused')
  expect(db().query("SELECT model FROM agent WHERE name='codex'").get()).toEqual(current)

  installResolvedOverrideRequest({
    code: 'agent.capacity-loss',
    reason: 'fixture',
    type: 'user',
    rulingId: null,
  })
  const output: string[] = []
  await agentCommand(['agent', 'set', 'codex', '--model', 'replacement-model'], {
    log: (value) => output.push(value),
    setExitCode: () => {},
  })
  const changed = db().query("SELECT model,probe_result FROM agent WHERE name='codex'").get() as {
    model: string
    probe_result: string
  }
  expect(changed.model).toBe('replacement-model')
  expect(JSON.parse(changed.probe_result).capacityLossAllowed).toMatchObject({
    jobs: eligibleJobs,
    at: expect.any(String),
  })
  expect(output.at(-1)).toBe(`capacity loss allowed for jobs: ${eligibleJobs.join(', ')}`)
})

test('a successful registration probe clears a quota cooldown', async () => {
  addRun({
    agent: 'codex',
    job: 'implement',
    status: 'failed',
    kind: 'quota',
    startedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  })
  expect(
    candidates('implement').find((candidate) => candidate.agent === 'codex')?.cooling,
  ).toContain('quota')
  const prior = db().query("SELECT probe_result FROM agent WHERE name='codex'").get() as {
    probe_result: string
  }
  const calls: string[] = []
  let probeInputs: unknown

  await agentCommand(
    ['agent', 'probe', 'codex'],
    { log: () => {}, setExitCode: () => {} },
    {
      probeAgent: async (name, inputs) => {
        calls.push(name)
        probeInputs = inputs
        return JSON.parse(prior.probe_result)
      },
    },
  )

  expect(calls).toEqual(['codex'])
  expect(probeInputs).toEqual({
    path: process.env.PATH,
    environment: process.env,
    fresh: false,
    cwd: process.cwd(),
  })
  expect(
    candidates('implement').find((candidate) => candidate.agent === 'codex')?.cooling,
  ).toBeNull()
  expect(
    db().query("SELECT probe, status FROM run WHERE agent='codex' AND job='agent-probe'").get(),
  ).toEqual({ probe: 1, status: 'ok' })
})

test('agent probe forwards the fresh option', async () => {
  const prior = db().query("SELECT probe_result FROM agent WHERE name='codex'").get() as {
    probe_result: string
  }
  let probeInputs: unknown

  await agentCommand(
    ['agent', 'probe', 'codex', '--fresh'],
    { log: () => {}, setExitCode: () => {} },
    {
      probeAgent: async (_name, inputs) => {
        probeInputs = inputs
        return JSON.parse(prior.probe_result)
      },
    },
  )

  expect(probeInputs).toEqual({
    path: process.env.PATH,
    environment: process.env,
    fresh: true,
    cwd: process.cwd(),
  })
})

test('a successful registration probe does not clear a billing hold', async () => {
  const original = db()
    .query("SELECT enabled,disabled_reason,probe_result FROM agent WHERE name='grok'")
    .get() as { enabled: number; disabled_reason: string | null; probe_result: string }
  const reason = `billing hold — restore the vendor balance or billing limit, then run '${PLATFORM_SLUG} agent set grok --enabled true'`
  db().query("UPDATE agent SET enabled=0,disabled_reason=? WHERE name='grok'").run(reason)
  refreshAgents()
  try {
    await agentCommand(
      ['agent', 'probe', 'grok'],
      { log: () => {}, setExitCode: () => {} },
      { probeAgent: async () => JSON.parse(original.probe_result) },
    )
    expect(db().query("SELECT enabled,disabled_reason FROM agent WHERE name='grok'").get()).toEqual(
      { enabled: 0, disabled_reason: reason },
    )
    await agentCommand(['agent', 'set', 'grok', '--enabled', 'true'], {
      log: () => {},
      setExitCode: () => {},
    })
    expect(db().query("SELECT enabled,disabled_reason FROM agent WHERE name='grok'").get()).toEqual(
      { enabled: 1, disabled_reason: null },
    )
  } finally {
    db()
      .query("UPDATE agent SET enabled=?,disabled_reason=? WHERE name='grok'")
      .run(original.enabled, original.disabled_reason)
    refreshAgents()
  }
})

test('an exhausted OpenRouter probe does not record cooldown-clearing success', async () => {
  const name = 'openrouter-budget-probe-test'
  const output: string[] = []
  let exitCode = 0
  try {
    await agentCommand(
      [
        'agent',
        'add',
        name,
        '--harness',
        'goose',
        '--backend',
        'vendor',
        '--model',
        'fixture-model',
        '--base-url',
        'https://openrouter.ai/api/v1',
        '--api-key-secret',
        'openrouter/api-key',
        '--billing',
        'metered',
      ],
      { log: () => {}, setExitCode: () => {} },
    )
    const prior = db().query("SELECT probe_result FROM agent WHERE name='codex'").get() as {
      probe_result: string
    }
    await agentCommand(
      ['agent', 'probe', name],
      {
        log: (value) => output.push(value),
        setExitCode: (code) => {
          exitCode = code
        },
      },
      {
        probeAgent: async () => ({
          ...JSON.parse(prior.probe_result),
          ok: true,
          billingHold: true,
          refusal:
            "the OpenRouter key's weekly limit of $250 is used ($250.02); it resets at 2026-10-26T00:00:00.000Z; raise the key's limit in OpenRouter Keys settings",
          budget: {
            kind: 'exhausted',
            limitUsd: 250,
            usedUsd: 250.02,
            resetInterval: 'weekly',
            resetsAt: '2026-10-26T00:00:00.000Z',
            refusal:
              "the OpenRouter key's weekly limit of $250 is used ($250.02); it resets at 2026-10-26T00:00:00.000Z; raise the key's limit in OpenRouter Keys settings",
          },
        }),
      },
    )

    expect(exitCode).toBe(1)
    expect(JSON.parse(output[0]!)).toMatchObject({ ok: true })
    expect(output[1]).toBe(
      "the OpenRouter key's weekly limit of $250 is used ($250.02); it resets at 2026-10-26T00:00:00.000Z; raise the key's limit in OpenRouter Keys settings",
    )
    expect(
      db().query("SELECT COUNT(*) count FROM run WHERE agent=? AND job='agent-probe'").get(name),
    ).toEqual({ count: 0 })
  } finally {
    removeAgent(name)
  }
})

test('agent add persists job, concurrency, and metered-routing flags', async () => {
  const output: string[] = []
  try {
    await agentCommand(
      [
        'agent',
        'add',
        'add-flags-test',
        '--harness',
        'codex',
        '--backend',
        'vendor',
        '--model',
        'test-model',
        '--jobs',
        'file-question',
        '--prefer',
        'file-question',
        '--max-concurrent',
        '1',
        '--route-metered',
        'true',
        '--trains-on-inputs',
        'true',
      ],
      { log: (value) => output.push(value), setExitCode: () => {} },
    )

    expect(JSON.parse(output[0]!)).toMatchObject({
      jobs: '["file-question"]',
      preferred_jobs: '["file-question"]',
      max_concurrent: 1,
      route_metered: 1,
      trains_on_inputs: 1,
      second_only: 0,
    })
  } finally {
    removeAgent('add-flags-test')
  }
})

test('agent share and unshare require an explicit space', async () => {
  for (const verb of ['share', 'unshare']) {
    await expect(
      agentCommand(['agent', verb, 'codex'], { log: () => {}, setExitCode: () => {} }),
    ).rejects.toThrow("required option '--space <space>' not specified")
  }
})

test('agent commands store and clear only an endpoint config path', async () => {
  const output: string[] = []
  try {
    await agentCommand(
      [
        'agent',
        'add',
        'endpoint-key-test',
        '--harness',
        'goose',
        '--backend',
        'vendor',
        '--model',
        'test-model',
        '--base-url',
        'https://example.test/v1',
        '--api-key-secret',
        'fixture/api-key',
      ],
      { log: (value) => output.push(value), setExitCode: () => {} },
    )
    expect(JSON.parse(output.pop()!)).toMatchObject({ api_key_secret: 'fixture/api-key' })

    await agentCommand(['agent', 'set', 'endpoint-key-test', '--clear-api-key-secret'], {
      log: (value) => output.push(value),
      setExitCode: () => {},
    })
    expect(JSON.parse(output.pop()!)).toMatchObject({ api_key_secret: null })
  } finally {
    removeAgent('endpoint-key-test')
  }
})

test('agent commands store and clear a credential provider slug', async () => {
  const output: string[] = []
  try {
    await agentCommand(
      [
        'agent',
        'add',
        'provider-test',
        '--harness',
        'goose',
        '--backend',
        'vendor',
        '--model',
        'test-model',
        '--provider',
        'openrouter',
      ],
      { log: (value) => output.push(value), setExitCode: () => {} },
    )
    expect(JSON.parse(output.pop()!)).toMatchObject({ provider: 'openrouter' })
    await agentCommand(['agent', 'set', 'provider-test', '--clear-provider'], {
      log: (value) => output.push(value),
      setExitCode: () => {},
    })
    expect(JSON.parse(output.pop()!)).toMatchObject({ provider: null })
    await expect(
      agentCommand(['agent', 'set', 'provider-test', '--provider', 'Not_A_Slug'], {
        log: () => {},
        setExitCode: () => {},
      }),
    ).rejects.toThrow('--provider must be a lowercase slug')
  } finally {
    removeAgent('provider-test')
  }
})

test('agent commands validate, store, show, and clear OpenRouter request settings', async () => {
  const name = 'request-settings-test'
  const output: string[] = []
  const presentation = { log: (value: string) => output.push(value), setExitCode: () => {} }
  try {
    await agentCommand(
      [
        'agent',
        'add',
        name,
        '--harness',
        'goose',
        '--backend',
        'vendor',
        '--model',
        'fixture',
        '--base-url',
        'http://fixture.invalid/v1',
        '--request-settings',
        '{"provider":{"ignore":["Morph"]}}',
      ],
      presentation,
    )
    expect(JSON.parse(output.pop()!).request_settings).toBe('{"provider":{"ignore":["Morph"]}}')

    await agentCommand(['agent', 'show', name], presentation)
    expect(JSON.parse(output.pop()!).request_settings).toEqual({
      provider: { ignore: ['Morph'] },
    })

    await expect(
      agentCommand(['agent', 'set', name, '--request-settings', '{"model":"other"}'], presentation),
    ).rejects.toThrow('--request-settings may not set reserved key "model"')
    await expect(
      agentCommand(['agent', 'set', name, '--request-settings', '{"max_tokens":7}'], presentation),
    ).rejects.toThrow('--request-settings may not set reserved key "max_tokens"')
    const unreachable = `${name}-no-base-url`
    await expect(
      agentCommand(
        [
          'agent',
          'add',
          unreachable,
          '--harness',
          'goose',
          '--backend',
          'vendor',
          '--model',
          'fixture',
          '--request-settings',
          '{}',
        ],
        presentation,
      ),
    ).rejects.toThrow(`agent "${unreachable}" has request settings but no base URL`)
    await expect(
      agentCommand(['agent', 'set', name, '--request-settings', '[]'], presentation),
    ).rejects.toThrow('--request-settings must be a JSON object')

    await agentCommand(['agent', 'set', name, '--max-concurrent', '2'], presentation)
    expect(JSON.parse(output.pop()!).request_settings).toBe('{"provider":{"ignore":["Morph"]}}')

    await agentCommand(['agent', 'set', name, '--clear-request-settings'], presentation)
    expect(JSON.parse(output.pop()!).request_settings).toBeNull()
  } finally {
    removeAgent(name)
  }
})

test('a keyed add defaults to metered, stays out of automatic routing, and may be named', async () => {
  const name = 'keyed-routing-test'
  const output: string[] = []
  try {
    await agentCommand(
      [
        'agent',
        'add',
        name,
        '--harness',
        'codex',
        '--backend',
        'vendor',
        '--model',
        'test-model',
        '--base-url',
        'https://example.test/v1',
        '--api-key-secret',
        'fixture/api-key',
        '--context-tokens',
        '200000',
      ],
      { log: (value) => output.push(value), setExitCode: () => {} },
    )
    expect(JSON.parse(output[0]!)).toMatchObject({ billing: 'metered' })
    const row = db().query('SELECT caps FROM agent WHERE name=?').get(name) as { caps: string }
    db()
      .query('UPDATE agent SET caps=?,probed_at=?,probe_result=? WHERE name=?')
      .run(
        JSON.stringify({ ...JSON.parse(row.caps), replyFile: true }),
        '2026-01-01T00:00:00.000Z',
        JSON.stringify({ ok: true }),
        name,
      )
    refreshAgents()
    expect(
      candidates('summarize', 0, { acpRuntimeGaps: () => null }).find(
        (candidate) => candidate.agent === name,
      ),
    ).toMatchObject({
      eligible: false,
      why: 'metered billing is not opted in for automatic routing',
    })
    expect(pick('summarize', name, 0, true, undefined, { acpRuntimeGaps: () => null })).toEqual({
      agent: name,
      reason: 'explicit --agent',
    })
  } finally {
    removeAgent(name)
  }
})

test('agent set accepts validated billing values', async () => {
  const output: string[] = []
  try {
    await agentCommand(
      [
        'agent',
        'add',
        'billing-set-test',
        '--harness',
        'codex',
        '--backend',
        'vendor',
        '--model',
        'test-model',
      ],
      { log: (value) => output.push(value), setExitCode: () => {} },
    )
    await agentCommand(['agent', 'set', 'billing-set-test', '--billing', 'free'], {
      log: (value) => output.push(value),
      setExitCode: () => {},
    })
    expect(JSON.parse(output.at(-1)!)).toMatchObject({ billing: 'free' })
    await expect(
      agentCommand(['agent', 'set', 'billing-set-test', '--billing', 'invalid'], {
        log: () => {},
        setExitCode: () => {},
      }),
    ).rejects.toThrow('unknown billing "invalid"')
  } finally {
    removeAgent('billing-set-test')
  }
})

test('agent set validates and clears the metered-routing opt-in', async () => {
  const output: string[] = []
  try {
    await agentCommand(
      [
        'agent',
        'add',
        'metered-route-set-test',
        '--harness',
        'codex',
        '--backend',
        'vendor',
        '--model',
        'test-model',
        '--route-metered',
        'true',
      ],
      { log: (value) => output.push(value), setExitCode: () => {} },
    )
    expect(JSON.parse(output.at(-1)!)).toMatchObject({ route_metered: 1 })
    await agentCommand(['agent', 'set', 'metered-route-set-test', '--route-metered', 'false'], {
      log: (value) => output.push(value),
      setExitCode: () => {},
    })
    expect(JSON.parse(output.at(-1)!)).toMatchObject({ route_metered: 0 })
    const presentation = {
      log: (value: string) => output.push(value),
      setExitCode: () => {},
    }
    const listedRow = async () => {
      output.length = 0
      await agentsCommand(false, presentation)
      return output.find((line) => line.startsWith('metered-route-set-test'))
    }
    expect(await listedRow()).not.toContain('second-only')
    await agentCommand(
      ['agent', 'set', 'metered-route-set-test', '--second-only', 'true'],
      presentation,
    )
    expect(JSON.parse(output.at(-1)!)).toMatchObject({ second_only: 1 })
    expect(await listedRow()).toContain('second-only')
    await agentCommand(
      ['agent', 'set', 'metered-route-set-test', '--second-only', 'false'],
      presentation,
    )
    expect(JSON.parse(output.at(-1)!)).toMatchObject({ second_only: 0 })
    await expect(
      agentCommand(['agent', 'set', 'metered-route-set-test', '--route-metered', 'sometimes'], {
        log: () => {},
        setExitCode: () => {},
      }),
    ).rejects.toThrow('--route-metered must be true or false')
  } finally {
    removeAgent('metered-route-set-test')
  }
})
