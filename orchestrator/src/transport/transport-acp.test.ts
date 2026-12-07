import { afterEach, describe, expect, test } from 'bun:test'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { AGENTS } from '../agent/agent-registry.ts'
import { decideEndpointApiKey } from '../agent/endpoint-api-key.ts'
import { runTempEnvironment } from '../run/run-worker-home.ts'
import {
  ACP_PILOT_TASK,
  acpRuntimeGaps,
  assertAcpAllowed,
  confineFsPath,
  decideAcpPermission,
  failureKindFromStop,
  isAcpPilotJob,
  outcomeFromTransport,
  resolveAcpLaunchBin,
  resolveCodexAcpBin,
  resolveTransportName,
  selectAgentForTransport,
  stopErrorMessage,
  transportPinIneligibility,
  valueMatchesStrictSchema,
} from './transport.ts'
import {
  ACP_FIXTURE_CANCELLED_TEXT,
  ACP_FIXTURE_EDIT_PERMISSION,
  ACP_FIXTURE_ELICITATION,
  ACP_FIXTURE_GOOSE_ESTIMATED_USAGE,
  ACP_FIXTURE_GOOSE_PROVIDER_USAGE,
  ACP_FIXTURE_GROK,
  ACP_FIXTURE_MALFORMED,
  ACP_FIXTURE_RATE_LIMIT,
  ACP_FIXTURE_REFUSAL,
  ACP_FIXTURE_SCHEMA,
  ACP_FIXTURE_STRUCTURED_OK,
  ACP_FIXTURE_TIMEOUT,
  ACP_FIXTURE_TOOL_READ,
  ACP_FIXTURE_TRUNCATED,
  ACP_FIXTURE_TRUNCATED_TEXT,
} from './transport-acp.fixtures.ts'
import {
  acpClientCapabilities,
  acpEnvironment,
  acpHarnessArgv,
  acpLeaderSocketPath,
  acpSandboxProfile,
  awaitAcpHandshake,
  grokEffectiveModel,
  grokSessionMeta,
  normalizeAcpTurn,
  persistAcpUpdates,
  resolveAcpEditLocations,
  writeGooseProviderConfig,
} from './transport-acp.ts'

test('ACP children receive the run temp environment', () => {
  const privateTemp = '/runs/sandbox-root/tmp'
  const childEnvironment = (privateTemp: string) =>
    acpEnvironment({
      agent: AGENTS.codex!,
      cwd: '/tmp',
      env: { PATH: '/bin' },
      prompt: 'test',
      outPath: '/tmp/out',
      startedAt: 0,
      recipeEnvironment: runTempEnvironment(privateTemp),
    })

  expect(childEnvironment(privateTemp)).toMatchObject({
    TMPDIR: privateTemp,
    TMP: privateTemp,
    TEMP: privateTemp,
    CLAUDE_CODE_TMPDIR: privateTemp,
  })
})

test.each([
  ['resolved endpoint key', { apiKeySecret: 'ENDPOINT_KEY' }, 'resolved-key'],
  ['local endpoint placeholder', {}, undefined],
] as const)('opencode receives the %s in its child configuration', (_label, row, resolved) => {
  const agent = {
    ...AGENTS.codex!,
    harness: 'opencode',
    baseUrl: 'https://example.test/v1',
    ...row,
  }
  const decision = decideEndpointApiKey(agent, resolved)
  expect(decision.ok).toBe(true)
  if (!decision.ok) return
  const environment = acpEnvironment({
    agent,
    cwd: '/tmp',
    env: decision.env,
    prompt: 'test',
    outPath: '/tmp/out',
    model: 'open/model',
    startedAt: 0,
    recipeEnvironment: {},
  })
  const config = JSON.parse(environment.OPENCODE_CONFIG_CONTENT!)
  expect(config.provider['orch-local'].options).toEqual({
    baseURL: 'https://example.test/v1',
    apiKey: resolved ?? 'local',
  })
})

test('goose points every XDG state directory at the confined harness state', () => {
  const environment = acpEnvironment({
    agent: { ...AGENTS.codex!, harness: 'goose' },
    cwd: '/tmp/worktree',
    env: {},
    prompt: 'test',
    outPath: '/tmp/run/output',
    startedAt: 0,
    recipeEnvironment: {},
    srt: {
      profile: {} as never,
      runtimeDir: '/tmp/runs/sandbox-root',
      temporaryDirectory: '/tmp/runs/sandbox-root/tmp',
    },
  })

  expect({
    XDG_STATE_HOME: environment.XDG_STATE_HOME,
    XDG_DATA_HOME: environment.XDG_DATA_HOME,
    XDG_CONFIG_HOME: environment.XDG_CONFIG_HOME,
  }).toEqual({
    XDG_STATE_HOME: '/tmp/runs/sandbox-root/harness',
    XDG_DATA_HOME: '/tmp/runs/sandbox-root/harness',
    XDG_CONFIG_HOME: '/tmp/runs/sandbox-root/harness',
  })
})

test('goose provider config replaces a file symlink without changing its target', () => {
  const root = mkdtempSync(join(tmpdir(), 'goose-provider-file-link-'))
  try {
    const configHome = join(root, 'config')
    const providerDirectory = join(configHome, 'goose', 'custom_providers')
    const target = join(root, 'target.json')
    mkdirSync(providerDirectory, { recursive: true })
    writeFileSync(target, 'target content')
    const providerPath = join(providerDirectory, 'fixture.json')
    symlinkSync(target, providerPath)

    writeGooseProviderConfig(configHome, { name: 'fixture', content: 'provider content' })

    expect(readFileSync(target, 'utf8')).toBe('target content')
    expect(lstatSync(providerPath).isSymbolicLink()).toBe(false)
    expect(readFileSync(providerPath, 'utf8')).toBe('provider content')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('goose provider config refuses a symlinked directory without writing through it', () => {
  const root = mkdtempSync(join(tmpdir(), 'goose-provider-directory-link-'))
  try {
    const configHome = join(root, 'config')
    const target = join(root, 'target')
    mkdirSync(configHome)
    mkdirSync(target)
    symlinkSync(target, join(configHome, 'goose'))

    expect(() =>
      writeGooseProviderConfig(configHome, { name: 'fixture', content: 'provider content' }),
    ).toThrow(`goose provider refusal: ${join(configHome, 'goose')} is not a real directory`)
    expect(lstatSync(join(target, 'custom_providers'), { throwIfNoEntry: false })).toBeUndefined()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

const ORCHESTRATOR_PACKAGE_NAME = `@${PLATFORM_SLUG}/orchestrator`

describe('ACP startup and partial-output bounds', () => {
  const never = new Promise<never>(() => {})
  const immediateTimer = (callback: () => void, delay: number) => {
    expect(delay).toBe(60_000)
    queueMicrotask(callback)
    return 1 as unknown as ReturnType<typeof setTimeout>
  }

  test.each(['initialize', 'session/new'] as const)(
    'a harness that never answers %s is terminated with a stage-named refusal',
    async (stage) => {
      let terminated = false
      await expect(
        awaitAcpHandshake({
          request: never,
          stage,
          harness: 'goose',
          pid: 4321,
          terminate: async () => {
            terminated = true
          },
          schedule: immediateTimer,
          unschedule: () => {},
        }),
      ).rejects.toThrow(`ACP handshake refusal: ${stage}`)
      expect(terminated).toBe(true)
      await expect(
        awaitAcpHandshake({
          request: never,
          stage,
          harness: 'goose',
          pid: 4321,
          terminate: async () => {},
          schedule: immediateTimer,
          unschedule: () => {},
        }),
      ).rejects.toThrow('goose harness (pid 4321)')
    },
  )

  test('termination cannot mask the stage-named refusal with its induced connection error', async () => {
    let rejectRequest: (error: Error) => void = () => {}
    const request = new Promise<never>((_resolve, reject) => {
      rejectRequest = reject
    })

    await expect(
      awaitAcpHandshake({
        request,
        stage: 'initialize',
        harness: 'goose',
        pid: 4321,
        terminate: async () => rejectRequest(new Error('ACP connection closed')),
        schedule: immediateTimer,
        unschedule: () => {},
      }),
    ).rejects.toThrow(
      'ACP handshake refusal: initialize timed out after 60000ms for goose harness (pid 4321)',
    )
  })

  test('an update is persisted before a pending prompt response can settle', () => {
    const root = mkdtempSync(join(tmpdir(), 'orch-acp-partial-'))
    const outPath = join(root, 'partial.out')
    try {
      persistAcpUpdates(outPath, 'session-partial', [
        {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'partial output' },
          },
        },
      ])
      expect(readFileSync(outPath, 'utf8')).toBe('partial output')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('ACP transport selection', () => {
  test('goose advertises its custom notification capability', () => {
    expect(acpClientCapabilities('goose')._meta).toEqual({
      goose: { customNotifications: true },
    })
    expect(acpClientCapabilities('opencode')._meta).toBeUndefined()
  })

  test('model-agnostic harnesses expose their ACP stdio command', () => {
    expect(acpHarnessArgv('opencode')).toEqual(['acp'])
    expect(acpHarnessArgv('goose')).toEqual(['acp'])
    expect(acpHarnessArgv('codex')).toEqual([])
  })
  test('defaults to cli, honors the flag and BOTTEGA_TRANSPORT', () => {
    expect(resolveTransportName(undefined, undefined)).toBe('cli')
    expect(resolveTransportName(undefined, '')).toBe('cli')
    expect(resolveTransportName('cli', 'acp')).toBe('cli')
    expect(resolveTransportName(undefined, 'acp')).toBe('acp')
    expect(resolveTransportName('acp')).toBe('acp')
    expect(() => resolveTransportName('grpc')).toThrow('unknown transport')
  })

  test('the pilot allow-list is the read-only jobs, mcp-query and diagnose among them', () => {
    expect(isAcpPilotJob('understand')).toBe(true)
    expect(isAcpPilotJob('file-question')).toBe(true)
    expect(isAcpPilotJob('canon-lookup')).toBe(true)
    expect(isAcpPilotJob('verify-claim')).toBe(true)
    expect(isAcpPilotJob('summarize')).toBe(true)
    expect(isAcpPilotJob('mcp-query')).toBe(true)
    expect(isAcpPilotJob('implement')).toBe(false)
    expect(isAcpPilotJob('diagnose')).toBe(true)
  })

  test('writing jobs require an explicitly named ACP agent', () => {
    const registered = { ...AGENTS.codex!, defaultTransport: 'acp' as const }
    expect(() => assertAcpAllowed('implement', 'codex')).toThrow(ACP_PILOT_TASK)
    expect(() => assertAcpAllowed('implement', 'codex')).toThrow('--agent <name>')
    expect(() => assertAcpAllowed('fix', undefined)).toThrow('--agent <name>')
    expect(() => assertAcpAllowed('fix', 'goose-trial', registered, false, true)).toThrow(
      '--agent <name>',
    )
    expect(() => assertAcpAllowed('fix', 'goose-trial', registered, true)).not.toThrow()
    expect(() => assertAcpAllowed('implement', 'goose-trial', registered, true)).not.toThrow()
  })

  test('issue-worker names the pilot jobs instead of repeating the agent remedy', () => {
    const registered = { ...AGENTS.codex!, defaultTransport: 'acp' as const }
    expect(() => assertAcpAllowed('issue-worker', 'goose-trial', registered, true)).toThrow(
      'only fix and implement',
    )
    expect(() => assertAcpAllowed('issue-worker', 'goose-trial', registered, true)).not.toThrow(
      '--agent',
    )
  })

  test('routing cannot select an ACP agent for a writing job', () => {
    const registered = { ...AGENTS.codex!, defaultTransport: 'acp' as const }
    expect(transportPinIneligibility('fix', 'goose-trial', registered, 'acp')).toContain(
      '--agent <name>',
    )
    expect(transportPinIneligibility('implement', 'goose-trial', registered, 'acp')).toContain(
      '--agent <name>',
    )
  })

  test('paid ACP agents are allowed and jobs outside the allow-list are refused', () => {
    expect(() => assertAcpAllowed('understand', 'grok')).not.toThrow()
    expect(() => assertAcpAllowed('review-lens', 'codex')).toThrow('named with --agent')
    expect(() => assertAcpAllowed('understand', 'codex')).not.toThrow()
    expect(() => assertAcpAllowed('understand', undefined)).not.toThrow()
  })

  test('a named ACP agent may run a review lens', () => {
    expect(() => assertAcpAllowed('review-lens', 'codex', undefined, true)).not.toThrow()
  })

  test('an opted-in ACP agent may be routed a review lens', () => {
    expect(() =>
      assertAcpAllowed(
        'review-lens',
        'metered-acp',
        {
          ...AGENTS.codex!,
          name: 'metered-acp',
          defaultTransport: 'acp',
        },
        false,
        true,
      ),
    ).not.toThrow()
    expect(() =>
      assertAcpAllowed('review-lens', 'metered-acp', {
        ...AGENTS.codex!,
        name: 'metered-acp',
        defaultTransport: 'acp',
      }),
    ).toThrow('require an agent named with --agent')
  })

  test('a transport pin excludes agents that cannot run on it', () => {
    const cliAgent = { ...AGENTS.codex!, defaultTransport: 'cli' as const }
    const acpAgent = {
      ...AGENTS.codex!,
      name: 'metered-acp',
      defaultTransport: 'acp' as const,
    }
    expect(transportPinIneligibility('review-lens', cliAgent.name, cliAgent, 'cli')).toBeNull()
    expect(transportPinIneligibility('review-lens', acpAgent.name, acpAgent, 'cli')).toContain(
      'not pinned cli transport',
    )
    expect(
      transportPinIneligibility('review-lens', acpAgent.name, acpAgent, 'acp', false, true),
    ).toBeNull()
  })

  test('an ACP pin reports the pilot refusal for a disallowed agent', () => {
    const acpAgent = {
      ...AGENTS.codex!,
      name: 'metered-acp',
      defaultTransport: 'acp' as const,
    }
    expect(transportPinIneligibility('review-lens', acpAgent.name, acpAgent, 'acp')).toContain(
      'require an agent named with --agent',
    )
  })

  test('installed paid-agent capability rows record native elicitation as unsupported', () => {
    for (const name of ['codex', 'grok']) {
      const agent = AGENTS[name]!
      expect(agent.defaultTransport).toBe('cli')
      expect(agent.acp?.nativeElicitation).toBe(false)
      expect(agent.acp?.nativeElicitationReason).toMatch(
        /emitted no elicitation\/create|unavailable/,
      )
    }
    expect(AGENTS.codex!.acp?.mcpServers).toBe(true)
    expect(AGENTS.grok!.acp?.mcpServers).toBe(false)
    expect(AGENTS.grok!.acp?.mcpReason).toContain('GROK_HOME fallback delivered')
  })

  test('grok model is passed through session/new and read back from the session', () => {
    expect(grokSessionMeta('grok-4.5')).toEqual({ modelId: 'grok-4.5' })
    expect(
      grokEffectiveModel(
        {
          models: { currentModelId: 'grok-4.5', availableModels: [] },
        },
        'grok-4.5',
        true,
      ),
    ).toBe('grok-4.5')
  })

  test('an explicit grok model the ACP session did not honor is refused with its anchor', () => {
    expect(() =>
      grokEffectiveModel(
        {
          models: { currentModelId: 'grok-4.6', availableModels: [] },
        },
        'grok-4.5',
        true,
      ),
    ).toThrow(`${ACP_PILOT_TASK} Grok ACP model refusal`)
    expect(() => grokEffectiveModel({}, 'grok-4.5', true)).toThrow('no effective model')
  })
})

describe('ACP event fixtures normalize to orchestrator outcomes', () => {
  test('context occupancy never becomes vendor tokens', () => {
    const result = normalizeAcpTurn(ACP_FIXTURE_STRUCTURED_OK)
    expect(result.status).toBe('ok')
    expect(outcomeFromTransport(result)).toEqual({ status: 'ok', failureKind: null })
    expect(result.output).toBe('{"status":"ok"}')
    expect(result.tokens).toBeNull()
    expect(result.sessionId).toBe('sess_parity_ok')
    expect(result.events.some((event) => event.kind === 'text')).toBe(true)
    expect(result.events.some((event) => event.kind === 'usage')).toBe(false)
    expect(
      result.events.some((event) => event.kind === 'stop' && event.reason === 'end_turn'),
    ).toBe(true)
  })

  test('PromptResponse.usage without token fields stays unreported rather than 0', () => {
    const result = normalizeAcpTurn({
      sessionId: 'sess_no_usage',
      updates: [
        {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'ok' },
          },
        },
      ],
      stopReason: 'end_turn',
      usage: {},
    })
    expect(result.tokens).toBeNull()
    expect(result.costUsd).toBeNull()
    expect(result.events.some((event) => event.kind === 'usage')).toBe(false)
  })

  test('PromptResponse.usage records vendor tokens but treats a source-less cost as estimated', () => {
    const result = normalizeAcpTurn({
      sessionId: 'sess_usage',
      updates: [
        {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'ok' },
          },
        },
      ],
      stopReason: 'end_turn',
      usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.002 },
    })
    expect(result.tokens).toBe(15)
    expect(result.vendorUsage?.inputTokens).toBe(10)
    expect(result.vendorUsage?.outputTokens).toBe(5)
    expect(result.costUsd).toBeNull()
    expect(result.vendorUsage?.estimatedCostUsd).toBe(0.002)
    expect(result.vendorUsage?.costSource).toBe('estimated')
  })

  test('provider-reported message costs sum without counting accumulated session cost', () => {
    const result = normalizeAcpTurn(ACP_FIXTURE_GOOSE_PROVIDER_USAGE, 'metered')
    expect(result.tokens).toBe(1_200)
    expect(result.vendorUsage?.inputTokens).toBe(1_000)
    expect(result.vendorUsage?.outputTokens).toBe(200)
    expect(result.costUsd).toBeCloseTo(0.03)
    expect(result.vendorUsage?.estimatedCostUsd).toBeNull()
    expect(result.vendorUsage?.costSource).toBe('billed')
  })

  test('subscription ACP usage keeps tokens but records no provider cost', () => {
    const result = normalizeAcpTurn(ACP_FIXTURE_GOOSE_PROVIDER_USAGE, 'subscription')
    expect(result.tokens).toBe(1_200)
    expect(result.costUsd).toBeNull()
    expect(result.vendorUsage.estimatedCostUsd).toBeNull()
    expect(result.vendorUsage.costSource).toBe('none')
    expect(result.events.find((event) => event.kind === 'usage')).toEqual({
      kind: 'usage',
      tokens: 1_200,
      costUsd: null,
      per: 'turn',
    })
  })

  test('an estimated message makes the run estimated rather than billed', () => {
    const result = normalizeAcpTurn(ACP_FIXTURE_GOOSE_ESTIMATED_USAGE)
    expect(result.tokens).toBe(440)
    expect(result.costUsd).toBeNull()
    expect(result.vendorUsage?.estimatedCostUsd).toBe(0.04)
    expect(result.vendorUsage?.costSource).toBe('estimated')
    expect(result.events.find((event) => event.kind === 'usage')).toMatchObject({ per: 'call' })
  })

  test('message token components fall back independently to prompt totals', () => {
    const result = normalizeAcpTurn({
      sessionId: 'sess_partial_tokens',
      updates: [
        {
          update: {
            sessionUpdate: 'message_usage',
            usage: { outputTokens: 5 },
          },
        },
        {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'done' },
          },
        },
      ],
      stopReason: 'end_turn',
      usage: { inputTokens: 100, outputTokens: 200 },
    })
    expect(result.vendorUsage.inputTokens).toBe(100)
    expect(result.vendorUsage.outputTokens).toBe(5)
    expect(result.tokens).toBe(105)
  })

  test('mixed provider and estimated message costs store only the whole-run estimate', () => {
    const result = normalizeAcpTurn({
      sessionId: 'sess_partial',
      updates: [
        {
          update: {
            sessionUpdate: 'message_usage',
            usage: { cost: 0.02, costSource: 'provider_reported' },
          },
        },
        {
          update: {
            sessionUpdate: 'message_usage',
            usage: { cost: 0.03, costSource: 'estimated' },
          },
        },
        {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'done' },
          },
        },
      ],
      stopReason: 'end_turn',
    })
    expect(result.costUsd).toBeNull()
    expect(result.vendorUsage?.estimatedCostUsd).toBeCloseTo(0.05)
    expect(result.vendorUsage?.costSource).toBe('partial')
  })

  test('a tool-using read records the tool and the answer', () => {
    const result = normalizeAcpTurn(ACP_FIXTURE_TOOL_READ)
    expect(result.status).toBe('ok')
    expect(result.output).toBe(`"${ORCHESTRATOR_PACKAGE_NAME}"`)
    expect(result.events.some((event) => event.kind === 'tool' && event.toolKind === 'read')).toBe(
      true,
    )
  })

  test('a completed read captures the target path and tool result', () => {
    const result = normalizeAcpTurn({
      sessionId: 'sess_probe',
      updates: [
        {
          sessionUpdate: 'tool_call',
          title: 'Read probe.txt',
          kind: 'read',
          status: 'completed',
          locations: [{ path: '/tmp/repo/probe.txt' }],
          content: [
            { type: 'content', content: { type: 'text', text: 'REGISTRATION_PROBE_FILE_OK\n' } },
          ],
        },
      ],
      stopReason: 'end_turn',
    })
    expect(
      result.events.some(
        (event) =>
          event.kind === 'tool' &&
          event.toolKind === 'read' &&
          event.status === 'completed' &&
          event.target === '/tmp/repo/probe.txt' &&
          event.result === 'REGISTRATION_PROBE_FILE_OK\n',
      ),
    ).toBe(true)
  })

  test('grok updates use terminal input plus output usage, not session-context used', () => {
    const result = normalizeAcpTurn(ACP_FIXTURE_GROK)
    expect(result.output).toBe(ORCHESTRATOR_PACKAGE_NAME)
    expect(result.tokens).toBe(101_505)
    expect(result.events.some((event) => event.kind === 'tool' && event.toolKind === 'read')).toBe(
      true,
    )
  })

  test('a schema-shaped reply is ok with the JSON body', () => {
    const result = normalizeAcpTurn(ACP_FIXTURE_SCHEMA)
    expect(result.status).toBe('ok')
    expect(result.output).toBe('{"verdict":"true"}')
  })

  test('a forced timeout is failed with timeout', () => {
    const result = normalizeAcpTurn(ACP_FIXTURE_TIMEOUT)
    expect(result.status).toBe('failed')
    expect(result.stopReason).toBe('timeout')
    expect(failureKindFromStop(result.stopReason, result.error)).toBe('timeout')
    expect(result.output).toBe('')
  })

  test('a malformed reply still surfaces the raw text as ok at this layer', () => {
    // Completeness of JSON is a later contract check. The transport's job is
    // to hand the bytes through; a single '{' is a successful turn with odd text.
    const result = normalizeAcpTurn(ACP_FIXTURE_MALFORMED)
    expect(result.status).toBe('ok')
    expect(result.output).toBe('{')
  })

  test('elicitation maps to asking', () => {
    const result = normalizeAcpTurn(ACP_FIXTURE_ELICITATION)
    expect(result.status).toBe('asking')
    expect(outcomeFromTransport(result).status).toBe('asking')
    expect(result.questions[0]?.question).toContain('two designs')
  })

  test('max_tokens and refusal map to orchestrator failure kinds', () => {
    const truncated = normalizeAcpTurn(ACP_FIXTURE_TRUNCATED)
    expect(truncated.status).toBe('failed')
    expect(failureKindFromStop(truncated.stopReason, truncated.error)).toBe('truncated')
    expect(truncated.error).toBe(stopErrorMessage('max_tokens'))
    const refused = normalizeAcpTurn(ACP_FIXTURE_REFUSAL)
    expect(refused.status).toBe('failed')
    expect(failureKindFromStop(refused.stopReason, refused.error)).toBe('content_refusal')
    expect(refused.error).toBe(stopErrorMessage('refusal'))
  })

  test('a recorded Goose daily allowance 429 is a daily quota failure, not quality evidence', () => {
    const limited = normalizeAcpTurn(ACP_FIXTURE_RATE_LIMIT)
    expect(limited.status).toBe('failed')
    expect(limited.failureKind).toBe('daily_quota')
  })

  test('partial text does not rescue a non-end_turn stop', () => {
    const truncated = normalizeAcpTurn(ACP_FIXTURE_TRUNCATED_TEXT)
    expect(truncated.status).toBe('failed')
    expect(truncated.failureKind).toBe('truncated')
    expect(truncated.output).toBe('partial answer')
    expect(truncated.exitCode).not.toBe(0)
    const cancelled = normalizeAcpTurn(ACP_FIXTURE_CANCELLED_TEXT)
    expect(cancelled.status).toBe('failed')
    expect(cancelled.failureKind).toBe('interrupted')
    expect(cancelled.output).toBe('partial before cancel')
    expect(cancelled.exitCode).not.toBe(0)
  })
})

describe('ACP defaults Codex and preflight names the missing piece', () => {
  test('ACP without an agent name pins Codex', () => {
    expect(selectAgentForTransport('acp', undefined)).toBe('codex')
    expect(selectAgentForTransport('acp', 'codex')).toBe('codex')
    expect(selectAgentForTransport('cli', undefined)).toBeUndefined()
    expect(selectAgentForTransport('cli', 'grok')).toBe('grok')
  })

  test('installing codex-acp or setting its path clears the default ACP executable gap', () => {
    const gap = acpRuntimeGaps({
      binPath: '/no/such/codex-acp',
      binExists: () => false,
    })
    expect(gap).toContain(ACP_PILOT_TASK)
    expect(gap).toContain('codex-acp')
    expect(gap).toContain('install codex-acp so it is on PATH')
    expect(gap).toContain('set BOTTEGA_ACP_BIN to its path')
    expect(
      acpRuntimeGaps({
        binPath: '/installed/codex-acp',
        binExists: () => true,
      }),
    ).toBeNull()
  })

  test('machine setup clears the ACP executable gap only for an installable agent harness', () => {
    const registered = { ...AGENTS.grok!, harness: 'grok' }
    const gap = acpRuntimeGaps({
      agentName: registered.name,
      agent: registered,
      platform: 'linux',
      which: () => null,
    })
    expect(gap).toContain(`${PLATFORM_SLUG} machine setup apply`)
    expect(
      acpRuntimeGaps({
        agentName: registered.name,
        agent: registered,
        which: () => '/installed/grok',
        binExists: () => true,
      }),
    ).toBeNull()
  })

  test('a catalogued harness without an install route names its executable in the text remedy', () => {
    const registered = {
      ...AGENTS.grok!,
      name: 'custom-acp',
      harness: 'opencode',
      bin: 'opencode',
    }
    const gap = acpRuntimeGaps({
      agentName: registered.name,
      agent: registered,
      platform: 'linux',
      which: () => null,
    })
    expect(gap).toContain('install opencode so it is on PATH')
    expect(gap).not.toContain(`${PLATFORM_SLUG} machine setup apply`)
  })

  test('a Codex row does not mistake the Codex CLI for the codex-acp launch executable', () => {
    const gap = acpRuntimeGaps({
      agentName: 'codex',
      agent: AGENTS.codex!,
      which: (name) => (name === 'codex' ? '/usr/bin/codex' : null),
      binExists: () => false,
    })
    expect(gap).toContain('codex-acp executable is not installed')
    expect(gap).toContain('set BOTTEGA_ACP_BIN to its path')
  })

  test('the shared ACP launch selector uses agent bins only for grok and generic harnesses', () => {
    const codexAcp = { env: { BOTTEGA_ACP_BIN: '/tools/codex-acp' } }
    expect(resolveAcpLaunchBin(AGENTS.grok!, codexAcp)).toBe(AGENTS.grok!.bin)
    expect(
      resolveAcpLaunchBin({ ...AGENTS.grok!, name: 'custom', harness: 'opencode' }, codexAcp),
    ).toBe(AGENTS.grok!.bin)
    expect(resolveAcpLaunchBin(AGENTS.codex!, codexAcp)).toBe('/tools/codex-acp')
  })

  test('installing checkout dependencies clears the ajv gap', () => {
    const gap = acpRuntimeGaps({
      ajvResolve: () => {
        throw new Error('Cannot find module')
      },
      binExists: () => true,
    })
    expect(gap).toContain(ACP_PILOT_TASK)
    expect(gap).toContain('ajv')
    expect(gap).toContain('bun install')
    expect(acpRuntimeGaps({ ajvResolve: () => '/installed/ajv', binExists: () => true })).toBeNull()
  })
})

describe('codex-acp executable resolution', () => {
  test('BOTTEGA_ACP_BIN wins when set', () => {
    expect(
      resolveCodexAcpBin({
        env: { BOTTEGA_ACP_BIN: '/override/codex-acp' },
        checkoutBin: '/checkout/orchestrator/node_modules/.bin/codex-acp',
        exists: () => true,
        which: () => '/usr/bin/codex-acp',
      }),
    ).toBe('/override/codex-acp')
  })

  test('the checkout-local binary wins over PATH when it exists', () => {
    expect(
      resolveCodexAcpBin({
        env: {},
        checkoutBin: '/checkout/orchestrator/node_modules/.bin/codex-acp',
        exists: (path) => path === '/checkout/orchestrator/node_modules/.bin/codex-acp',
        which: () => '/usr/bin/codex-acp',
      }),
    ).toBe('/checkout/orchestrator/node_modules/.bin/codex-acp')
  })

  test('PATH is used when the checkout-local binary is absent', () => {
    expect(
      resolveCodexAcpBin({
        env: {},
        checkoutBin: '/checkout/orchestrator/node_modules/.bin/codex-acp',
        exists: () => false,
        which: () => '/usr/bin/codex-acp',
      }),
    ).toBe('/usr/bin/codex-acp')
  })

  test('the refusal names both remedies', () => {
    expect(() =>
      resolveCodexAcpBin({
        env: {},
        checkoutBin: '/checkout/orchestrator/node_modules/.bin/codex-acp',
        exists: () => false,
        which: () => null,
      }),
    ).toThrow('set BOTTEGA_ACP_BIN to its path, or install it so it is on PATH')
  })
})

describe('ACP client-served fs is confined to the worktree', () => {
  const roots: string[] = []
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  test('the grok leader socket is the only socket added to the srt profile', () => {
    const profile = {
      network: {
        allowedDomains: [],
        deniedDomains: [],
        allowUnixSockets: [],
        allowLocalBinding: true,
      },
      filesystem: { denyRead: [], allowWithinDeny: ['/tree'], allowWrite: ['/run'], denyWrite: [] },
    }
    const confined = acpSandboxProfile(profile, '/run/grok.leader.sock')
    expect(confined.network.allowUnixSockets).toEqual(['/run/grok.leader.sock'])
    expect(confined.filesystem).toEqual(profile.filesystem)
    expect(acpLeaderSocketPath('/evidence/out.txt', '/run')).toBe('/run/grok-leader.sock')
    expect(acpLeaderSocketPath('/evidence/out.txt')).toBe('/evidence/out.txt.leader.sock')
  })
  test('a path inside the worktree is allowed; a path outside is refused by name', () => {
    const root = mkdtempSync(join(tmpdir(), 'orch-acp-fs-'))
    roots.push(root)
    const inside = join(root, 'notes.txt')
    writeFileSync(inside, 'ok')
    expect(confineFsPath(inside, root)).toBe(realpathSync(inside))
    expect(confineFsPath('notes.txt', root)).toBe(realpathSync(inside))
    expect(() => confineFsPath('/etc/passwd', root)).toThrow('ACP fs.readTextFile refused')
    expect(() => confineFsPath('/etc/passwd', root)).toThrow('outside the run worktree')
  })

  test('a missing path is still confined by its resolved parent', () => {
    const root = mkdtempSync(join(tmpdir(), 'orch-acp-fs-missing-'))
    roots.push(root)
    mkdirSync(join(root, 'src'))
    expect(confineFsPath(join(root, 'src', 'missing', 'nope.ts'), root)).toBe(
      join(realpathSync(join(root, 'src')), 'missing', 'nope.ts'),
    )
    expect(() => confineFsPath(join(tmpdir(), 'outside-nope.ts'), root)).toThrow(
      'ACP fs.readTextFile refused',
    )
  })

  test('a missing path below a symlink out of the root is refused', () => {
    const root = mkdtempSync(join(tmpdir(), 'orch-acp-fs-symlink-root-'))
    const outside = mkdtempSync(join(tmpdir(), 'orch-acp-fs-symlink-outside-'))
    roots.push(root, outside)
    symlinkSync(outside, join(root, 'link'))
    expect(() => confineFsPath(join(root, 'link', 'missing', 'reply.json'), root)).toThrow(
      'outside the run worktree',
    )
  })

  test('a dangling symlink to a missing path outside the root is refused', () => {
    const root = mkdtempSync(join(tmpdir(), 'orch-acp-fs-dangling-root-'))
    const outside = mkdtempSync(join(tmpdir(), 'orch-acp-fs-dangling-outside-'))
    roots.push(root, outside)
    const link = join(root, 'reply.json')
    symlinkSync(join(outside, 'missing.json'), link)
    expect(() => confineFsPath(link, root, 'writeTextFile')).toThrow('outside the allowed root')
  })
})

describe('ACP permission policy', () => {
  const roots: string[] = []
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  test('the permission edge refuses a dangling symlink out of scratch', () => {
    const root = mkdtempSync(join(tmpdir(), 'orch-acp-permission-dangling-root-'))
    const outside = mkdtempSync(join(tmpdir(), 'orch-acp-permission-dangling-outside-'))
    const link = join(root, 'reply.json')
    roots.push(root, outside)
    symlinkSync(join(outside, 'missing.json'), link)
    const resolved = resolveAcpEditLocations({ writing: false, worktree: '/tree', scratch: root }, [
      { path: link },
    ])
    expect(
      decideAcpPermission(
        'edit',
        ACP_FIXTURE_EDIT_PERMISSION.options,
        resolved?.locations,
        resolved?.admittedRoots,
      ).decision,
    ).toBe('reject')
  })

  test('the permission edge allows a genuinely missing nested path in scratch', () => {
    const root = mkdtempSync(join(tmpdir(), 'orch-acp-permission-missing-root-'))
    roots.push(root)
    const location = join(root, 'missing', 'reply.json')
    const resolved = resolveAcpEditLocations({ writing: false, worktree: '/tree', scratch: root }, [
      { path: location },
    ])
    expect(resolved?.locations).toEqual([join(realpathSync(root), 'missing', 'reply.json')])
    expect(
      decideAcpPermission(
        'edit',
        ACP_FIXTURE_EDIT_PERMISSION.options,
        resolved?.locations,
        resolved?.admittedRoots,
      ).decision,
    ).toBe('allow')
  })

  test('the permission edge rejects a relative location', () => {
    const root = mkdtempSync(join(tmpdir(), 'orch-acp-permission-relative-root-'))
    roots.push(root)
    const resolved = resolveAcpEditLocations({ writing: false, worktree: '/tree', scratch: root }, [
      { path: 'reply.json' },
    ])
    expect(resolved).toBeNull()
    expect(
      decideAcpPermission(
        'edit',
        ACP_FIXTURE_EDIT_PERMISSION.options,
        resolved?.locations,
        resolved?.admittedRoots,
      ).decision,
    ).toBe('reject')
  })

  test('an edit confined to scratch is allowed once', () => {
    const root = '/runs/41/scratch'
    const edit = decideAcpPermission(
      ACP_FIXTURE_EDIT_PERMISSION.toolKind,
      ACP_FIXTURE_EDIT_PERMISSION.options,
      [`${root}/reply.json`],
      [root],
    )
    expect(edit).toEqual({
      decision: 'allow',
      outcome: { outcome: 'selected', optionId: 'allow-once' },
    })
  })

  test('one edit location outside scratch rejects the whole request', () => {
    const root = '/runs/41/scratch'
    expect(
      decideAcpPermission(
        'edit',
        ACP_FIXTURE_EDIT_PERMISSION.options,
        [`${root}/reply.json`, '/runs/41/prompt.txt'],
        [root],
      ).decision,
    ).toBe('reject')
  })

  test('a parent traversal out of scratch is rejected', () => {
    const root = '/runs/41/scratch'
    expect(
      decideAcpPermission(
        'edit',
        ACP_FIXTURE_EDIT_PERMISSION.options,
        [`${root}/../prompt.txt`],
        [root],
      ).decision,
    ).toBe('reject')
  })

  test('an edit without locations or a scratch root is rejected', () => {
    const options = ACP_FIXTURE_EDIT_PERMISSION.options
    expect(decideAcpPermission('edit', options, [], []).decision).toBe('reject')
    expect(decideAcpPermission('edit', options, ['/runs/41/scratch/reply.json']).decision).toBe(
      'reject',
    )
  })

  test('an edit never selects allow_always', () => {
    const root = '/runs/41/scratch'
    expect(
      decideAcpPermission(
        'edit',
        [
          { optionId: 'allow-session', kind: 'allow_always' },
          { optionId: 'reject-once', kind: 'reject_once' },
        ],
        [`${root}/reply.json`],
        [root],
      ).decision,
    ).toBe('reject')
  })

  test('a read-class tool is unchanged and a rejected edit is recorded', () => {
    const allow = decideAcpPermission('read', ACP_FIXTURE_EDIT_PERMISSION.options)
    expect(allow.decision).toBe('allow')
    const edit = decideAcpPermission(
      ACP_FIXTURE_EDIT_PERMISSION.toolKind,
      ACP_FIXTURE_EDIT_PERMISSION.options,
    )
    expect(edit.decision).toBe('reject')
    expect(edit.outcome).toEqual({ outcome: 'selected', optionId: 'reject-once' })
    const result = normalizeAcpTurn({
      sessionId: 'sess_edit',
      updates: [
        {
          sessionId: 'sess_edit',
          update: {
            sessionUpdate: 'tool_call',
            title: ACP_FIXTURE_EDIT_PERMISSION.title,
            kind: 'edit',
            status: 'failed',
          },
        },
      ],
      permissionEvents: [
        {
          kind: 'permission',
          title: ACP_FIXTURE_EDIT_PERMISSION.title,
          optionKinds: ACP_FIXTURE_EDIT_PERMISSION.options.map((option) => option.kind),
          toolKind: 'edit',
          decision: edit.decision,
        },
      ],
      stopReason: 'end_turn',
    })
    expect(
      result.events.some(
        (event) =>
          event.kind === 'permission' && event.decision === 'reject' && event.toolKind === 'edit',
      ),
    ).toBe(true)
  })

  test('execute and write-class tools are rejected', () => {
    const options = ACP_FIXTURE_EDIT_PERMISSION.options
    expect(decideAcpPermission('execute', options).decision).toBe('reject')
    expect(decideAcpPermission('delete', options).decision).toBe('reject')
    expect(decideAcpPermission('move', options).decision).toBe('reject')
  })
})

describe('strict schema matching used on the ACP path', () => {
  test('a malformed object fails the same strict subset Codex --output-schema uses', () => {
    const schema = {
      type: 'object',
      additionalProperties: false,
      required: ['verdict'],
      properties: { verdict: { type: 'string' } },
    }
    expect(valueMatchesStrictSchema(schema, { verdict: 'true' }).ok).toBe(true)
    expect(valueMatchesStrictSchema(schema, { verdict: 'true', extra: 1 }).ok).toBe(false)
    expect(valueMatchesStrictSchema(schema, '{').ok).toBe(false)
  })

  test('a validator load failure is an error naming the cause, not a mismatch', () => {
    const schema = {
      type: 'object',
      additionalProperties: false,
      required: ['verdict'],
      properties: { verdict: { type: 'string' } },
    }
    expect(() =>
      valueMatchesStrictSchema(schema, { verdict: 'true' }, () => {
        throw new Error('Cannot find module ajv/dist/2020.js from /$bunfs/root')
      }),
    ).toThrow('Cannot find module ajv/dist/2020.js from /$bunfs/root')
  })

  test('a schema compile failure is returned with its cause', () => {
    const result = valueMatchesStrictSchema({ type: 'not-a-json-schema-type' }, {})
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.failures[0]).toMatch(/^schema did not compile: /)
  })
})
