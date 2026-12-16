import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dir } from '../../test/preload.ts'
import { db } from '../database/db.ts'
import { readEventLog, runEventsPath } from '../events.ts'
import { mintStdioPingServer } from '../mcp/mcp-probe.ts'
import { parseCodexAccountId } from '../transport/codex-account.ts'
import type { AgentTransport, TransportHandle, TransportResult } from '../transport/transport.ts'
import { EMPTY_VENDOR_USAGE } from '../transport/vendor-usage.ts'
import { runProbeTurn } from './agent-probe-turn.ts'
import { type Agent, BUILTIN_AGENTS } from './agents.ts'

const fakeAuthTokenValues = [
  'fake_dev_2482_access_token',
  'fake_dev_2482_refresh_token',
  'fake_dev_2482_id_token',
] as const
const quotaAccountId = parseCodexAccountId(
  JSON.stringify({
    tokens: {
      account_id: 'test-account',
      access_token: fakeAuthTokenValues[0],
      refresh_token: fakeAuthTokenValues[1],
      id_token: fakeAuthTokenValues[2],
    },
  }),
)
const quotaReadings = {
  quotaAccountId,
  quotaUsedPercentStart: 12,
  quotaUsedPercentEnd: 13,
  quotaWindowMinutes: 10_080,
  quotaResetsAt: 1_800_000_000,
}

const originalHome = process.env.HOME
const originalCodexHome = process.env.CODEX_HOME

function restoreProbeHomeEnvironment(): void {
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalCodexHome === undefined) delete process.env.CODEX_HOME
  else process.env.CODEX_HOME = originalCodexHome
}

function releaseProbeHomeFixtures(): void {
  for (const name of ['operator-home', 'probe-scratch'])
    rmSync(join(dir, name), { recursive: true, force: true })
}

async function capturedProbeEnvironment(
  name: string,
  agent: Agent,
  scratch: string,
): Promise<Record<string, string>> {
  const base = probeTransport()
  let environment: Record<string, string> = {}
  await runProbeTurn({
    name,
    agent,
    scratch,
    transport: {
      ...base,
      start: async (options) => {
        environment = options.env
        return base.start(options)
      },
    },
    id: `environment-${name}`,
    prompt: 'probe',
  })
  return environment
}

describe('probe environment quota rollout home', () => {
  afterEach(() => {
    restoreProbeHomeEnvironment()
    releaseProbeHomeFixtures()
  })

  describe('without an explicit CODEX_HOME', () => {
    const operatorHome = join(dir, 'operator-home')
    beforeEach(() => {
      mkdirSync(join(operatorHome, '.codex'), { recursive: true })
      writeFileSync(join(operatorHome, '.codex', 'auth.json'), '{}')
      writeFileSync(join(operatorHome, '.codex', 'config.toml'), '')
      process.env.HOME = operatorHome
      delete process.env.CODEX_HOME
    })

    test('confines CODEX_HOME under the probe scratch directory for a codex harness', async () => {
      const scratch = join(dir, 'probe-scratch')
      const environment = await capturedProbeEnvironment(
        'codex',
        { ...BUILTIN_AGENTS.codex!, harness: 'codex' },
        scratch,
      )

      expect(environment.CODEX_HOME).toBe(join(scratch, 'codex'))
    })

    test('does not add CODEX_HOME for a non-codex harness', async () => {
      const environment = await capturedProbeEnvironment(
        'grok',
        { ...BUILTIN_AGENTS.grok!, harness: 'grok' },
        dir,
      )

      expect(environment.CODEX_HOME).toBeUndefined()
    })
  })

  describe('with an explicit CODEX_HOME', () => {
    beforeEach(() => {
      process.env.HOME = '/operator'
      process.env.CODEX_HOME = '/explicit/codex'
    })

    test('keeps the explicit home for a codex harness', async () => {
      const environment = await capturedProbeEnvironment(
        'codex',
        { ...BUILTIN_AGENTS.codex!, harness: 'codex' },
        dir,
      )

      expect(environment.CODEX_HOME).toBe('/explicit/codex')
    })
  })
})

function collectedResult(status: 'ok' | 'failed' = 'ok'): TransportResult {
  const failed = status === 'failed'
  return {
    output: failed ? 'quota exhausted' : 'ok',
    stdout: '',
    stderr: '',
    raw: '',
    parsed: null,
    tokens: null,
    costUsd: null,
    vendorUsage: EMPTY_VENDOR_USAGE,
    quotaReadings,
    sessionId: null,
    stopReason: failed ? 'error' : 'end_turn',
    error: failed ? 'quota exhausted' : null,
    exitCode: failed ? 1 : 0,
    pid: null,
    events: [],
    asking: false,
    failureKind: failed ? 'quota' : null,
    status,
    questions: [],
  }
}

function probeTransport(status: 'ok' | 'failed' = 'ok'): AgentTransport {
  const handle: TransportHandle = {
    pid: null,
    kill() {},
    prompt: async () => {},
    async *events() {},
    cancel: async () => {},
    collect: async () => collectedResult(status),
  }
  return {
    name: 'cli',
    canInjectMidTurn: false,
    configuredAsk: () => null,
    start: async () => handle,
    prompt: (turn, text) => turn.prompt(text),
    events: (turn) => turn.events(),
    cancel: (turn) => turn.cancel(),
    resume: async () => handle,
  }
}

test("a probe turn's environment reaches transport start and overrides the agent value", async () => {
  const base = probeTransport('ok')
  let startedEnvironment: Record<string, string> = {}
  const capturing: AgentTransport = {
    ...base,
    start: async (opts) => {
      startedEnvironment = opts.env
      return base.start(opts)
    },
  }

  await runProbeTurn({
    name: 'grok',
    scratch: dir,
    agent: { ...BUILTIN_AGENTS.grok!, env: () => ({ PROBE_OVERRIDE: 'agent' }) },
    transport: capturing,
    id: 'environment-override',
    prompt: 'probe',
    environment: { PROBE_OVERRIDE: 'turn' },
  })

  expect(startedEnvironment.PROBE_OVERRIDE).toBe('turn')
})

test('a writing probe prepares and carries its writer temp directory before transport start', async () => {
  const scratch = mkdtempSync(join(dir, 'writing-probe-temp-'))
  const writingScratch = join(scratch, 'writing')
  const temporaryDirectory = join(writingScratch, 'tmp')
  const base = probeTransport()
  let startedSrt: Parameters<AgentTransport['start']>[0]['srt']
  let existedAtStart = false
  try {
    await runProbeTurn({
      name: 'grok',
      scratch,
      agent: BUILTIN_AGENTS.grok!,
      transport: {
        ...base,
        start: async (options) => {
          startedSrt = options.srt
          existedAtStart = existsSync(temporaryDirectory)
          return base.start(options)
        },
      },
      id: 'writing-temp',
      prompt: 'probe',
      writing: {
        cwd: join(scratch, 'repo'),
        scratchDir: writingScratch,
        runtimeDir: join(scratch, 'runtime'),
        harnessStateDir: join(scratch, 'runtime', 'harness'),
        workerHomeDir: join(scratch, 'runtime', 'home'),
        profile: {} as never,
      },
    })

    expect(startedSrt?.temporaryDirectory).toBe(temporaryDirectory)
    expect(existedAtStart).toBe(true)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('a probe turn gives a CLI harness the same MCP scope a run gets', async () => {
  const base = probeTransport('ok')
  const started: Record<string, unknown>[] = []
  const capturing: AgentTransport = {
    ...base,
    start: async (opts) => {
      started.push(opts as unknown as Record<string, unknown>)
      return base.start(opts)
    },
  }
  const agent = { ...BUILTIN_AGENTS.codex!, defaultTransport: 'cli' as const }
  const scratch = mkdtempSync(join(dir, 'probe-mcp-scope-'))
  mkdirSync(join(scratch, 'repo'), { recursive: true })
  mintStdioPingServer(join(scratch, 'repo'))
  for (const mcp of [true, false])
    await runProbeTurn({
      name: 'codex',
      scratch,
      agent,
      transport: capturing,
      id: `mcp-scope-${mcp}`,
      prompt: 'probe',
      mcp,
    })
  const withMcp = started[0]!.projectServers as Record<string, unknown> | undefined
  expect(Object.keys(withMcp ?? {}).length).toBeGreaterThan(0)
  expect(started[0]!.withheldProjectServers).toBeDefined()
  expect(Object.keys(withMcp ?? {})).toContain('minted')
  expect(started[1]!.projectServers).toBeUndefined()
  rmSync(scratch, { recursive: true, force: true })
})

test('a provider probe turn records the credential that paid for it', async () => {
  await runProbeTurn({
    name: 'provider-probe',
    scratch: dir,
    agent: { ...BUILTIN_AGENTS.grok!, provider: 'openrouter' },
    transport: probeTransport(),
    id: 'credential-payment',
    prompt: 'probe',
    resolveEndpoint: async (row) => ({
      row,
      key: { secretName: null, source: 'agent', projectName: null },
      resolve: async () => ({ OPENAI_API_KEY: 'fixture' }),
      credential: {
        credentialId: 'credential-probe-fixture',
        payer: 'shared',
        binding: 'project',
      },
    }),
  })

  expect(
    db()
      .query(`SELECT credential_id,credential_payer,credential_binding FROM run WHERE job=?`)
      .get('agent-probe-credential-payment'),
  ).toEqual({
    credential_id: 'credential-probe-fixture',
    credential_payer: 'shared',
    credential_binding: 'project',
  })
})

test.each(['ok', 'failed'] as const)(
  'a collected %s probe turn persists its quota reading',
  async (status) => {
    await runProbeTurn({
      name: 'codex',
      scratch: dir,
      agent: BUILTIN_AGENTS.codex!,
      transport: probeTransport(status),
      id: `quota-reading-${status}`,
      prompt: 'report quota',
    })

    expect(
      db()
        .query(
          `SELECT quota_account_id, quota_used_percent_start, quota_used_percent_end,
                  quota_window_minutes, quota_resets_at
             FROM run WHERE job=?`,
        )
        .get(`agent-probe-quota-reading-${status}`),
    ).toEqual({
      quota_account_id: quotaReadings.quotaAccountId,
      quota_used_percent_start: quotaReadings.quotaUsedPercentStart,
      quota_used_percent_end: quotaReadings.quotaUsedPercentEnd,
      quota_window_minutes: quotaReadings.quotaWindowMinutes,
      quota_resets_at: quotaReadings.quotaResetsAt,
    })
  },
)

test('a quota account reaches the run row without exposing auth token text in outputs', async () => {
  const result = await runProbeTurn({
    name: 'codex',
    scratch: dir,
    agent: BUILTIN_AGENTS.codex!,
    transport: probeTransport('failed'),
    id: 'quota-account-redaction',
    prompt: 'report quota',
  })
  const row = db()
    .query(`SELECT record_id,quota_account_id,error FROM run WHERE job=?`)
    .get('agent-probe-quota-account-redaction') as {
    record_id: string
    quota_account_id: string | null
    error: string | null
  }
  expect(row.quota_account_id).toBe('test-account')

  const everyOutput = JSON.stringify({
    reply: result,
    logs: readEventLog(runEventsPath(row.record_id)),
    error: row.error,
    run: row,
  })
  for (const token of fakeAuthTokenValues) expect(everyOutput).not.toContain(token)
})

test('a probe warning is recorded against the probe run row', async () => {
  const base = probeTransport('ok')
  const capturing: AgentTransport = {
    ...base,
    start: async (opts) => {
      opts.onWarning?.('codex rollout slice dropped')
      return base.start(opts)
    },
  }
  await runProbeTurn({
    name: 'grok',
    scratch: dir,
    agent: BUILTIN_AGENTS.grok!,
    transport: capturing,
    id: 'warning-sink',
    prompt: 'probe',
  })

  const row = db()
    .query(`SELECT record_id FROM run WHERE job=?`)
    .get('agent-probe-warning-sink') as { record_id: string }
  expect(
    readEventLog(runEventsPath(row.record_id)).some(
      (event) => event.type === 'warning' && event.text.includes('codex rollout slice dropped'),
    ),
  ).toBe(true)
})

test('a refused codex probe environment records a failed turn, not a running row', async () => {
  const operatorHome = join(dir, 'operator-home-refused')
  const scratch = join(dir, 'probe-scratch-refused')
  mkdirSync(join(operatorHome, '.codex'), { recursive: true })
  process.env.HOME = operatorHome
  delete process.env.CODEX_HOME
  try {
    const result = await runProbeTurn({
      name: 'codex',
      scratch,
      agent: { ...BUILTIN_AGENTS.codex!, harness: 'codex' },
      transport: probeTransport('ok'),
      id: 'refused-home',
      prompt: 'report quota',
    })

    expect(result.status).toBe('failed')
    const row = db()
      .query(`SELECT status, error FROM run WHERE job=?`)
      .get('agent-probe-refused-home') as { status: string; error: string | null }
    expect(row.status).toBe('failed')
    expect(row.status).not.toBe('running')
    expect(row.error).toContain('auth.json')
  } finally {
    restoreProbeHomeEnvironment()
    rmSync(operatorHome, { recursive: true, force: true })
    rmSync(scratch, { recursive: true, force: true })
  }
})
