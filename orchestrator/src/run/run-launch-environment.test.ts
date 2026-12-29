import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigClientError } from '../../../shared/config-client.ts'
import { HostedSecretError } from '../../../shared/hosted-secrets.ts'
import { scriptedTransport } from '../../test/fake-transport.ts'
import { type AgentRow, rowAgent } from '../agent/agent-registry.ts'
import { CLAUDE_OAUTH_ENV_NAME } from '../agent/claude-oauth-token.ts'
import { writeAcpFile } from '../transport/acp-fs-write.ts'
import { createAcpTrace } from '../transport/acp-trace.ts'
import { resolveAcpLaunchBin } from '../transport/transport.ts'
import { acpHarnessArgv } from '../transport/transport-acp.ts'
import { prepareFiles, runScratchDir } from './run-artifacts.ts'
import { resolveRunLaunchEnvironment } from './run-launch-environment.ts'

const token = 'fake_claude_oauth_token'
const claudeCodeAgent = rowAgent({
  name: 'claude-fixture',
  harness: 'claude-code',
  backend: 'vendor',
  model: 'fixture-model',
  base_url: null,
  api_key_secret: null,
  provider: null,
  request_settings: null,
  transport: 'acp',
  caps: JSON.stringify({
    readsRepo: true,
    mcp: true,
    discoversMcpFromCwd: false,
    schema: false,
    writesRepo: true,
    resumable: false,
    contextTokens: 200_000,
  }),
  billing: 'subscription',
  operated_by: 'vendor',
  enabled: 1,
  disabled_reason: null,
  probed_at: null,
  probe_result: null,
  jobs: null,
  preferred_jobs: null,
  max_concurrent: null,
  route_metered: 0,
  trains_on_inputs: 0,
  second_only: 0,
} satisfies AgentRow)

test('the launch environment merges inherited, endpoint, and OAuth values by precedence', async () => {
  const environment = await resolveRunLaunchEnvironment(
    claudeCodeAgent,
    { INHERITED_ONLY: 'inherited', PRECEDENCE: 'inherited' },
    async () => ({ ENDPOINT_ONLY: 'endpoint', PRECEDENCE: 'endpoint' }),
    null,
    { resolveClaudeOAuth: async () => ({ state: 'resolved', value: token }) },
  )
  const argv = [
    resolveAcpLaunchBin(claudeCodeAgent, {
      checkoutBin: '/fixture/codex-acp',
      exists: () => true,
    }),
    ...acpHarnessArgv(claudeCodeAgent.harness!),
  ]

  expect(environment).toEqual({
    INHERITED_ONLY: 'inherited',
    ENDPOINT_ONLY: 'endpoint',
    PRECEDENCE: 'endpoint',
    CLAUDE_CODE_OAUTH_TOKEN: token,
  })
  expect(argv).toEqual(['/fixture/codex-acp'])
  expect(argv).not.toContain(token)
})

test('an unreadable OAuth token refuses at the launch seam', async () => {
  const unreadable = new HostedSecretError(
    'anthropic/oauth-token',
    'hosted-failure',
    new ConfigClientError('response', '/v1/config/credentials', 403),
  )

  await expect(
    resolveRunLaunchEnvironment(claudeCodeAgent, {}, async () => ({}), null, {
      resolveClaudeOAuth: async () => {
        throw unreadable
      },
      claudeResolutionOptions: { sleep: async () => expect.unreachable() },
    }),
  ).rejects.toThrow('cleared by: restore hosted secret access, then retry')
})

test('a claude-code launch keeps its OAuth token out of every run file and ACP trace', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orch-claude-oauth-artifacts-'))
  const runs = join(root, 'runs')
  const traceDirectory = join(root, 'trace')
  const runId = 'claude-oauth-artifact-fixture'
  const prompt = 'Return the fixture reply without repeating credentials.'
  const reply = '{"answer":"fixture complete"}\n'
  const environment = await resolveRunLaunchEnvironment(
    claudeCodeAgent,
    { BOTTEGA_ACP_TRACE: traceDirectory, BOTTEGA_RUN_ID: runId },
    async () => ({}),
    null,
    { resolveClaudeOAuth: async () => ({ state: 'resolved', value: token }) },
  )
  const { promptPath, outputPath } = prepareFiles(runs, runId, null, prompt)
  const scratch = runScratchDir(runId, runs)
  const worktree = join(root, 'worktree')
  mkdirSync(scratch, { recursive: true })
  mkdirSync(worktree)
  const argv = [
    resolveAcpLaunchBin(claudeCodeAgent, {
      checkoutBin: '/fixture/codex-acp',
      exists: () => true,
    }),
    ...acpHarnessArgv(claudeCodeAgent.harness!),
  ]
  const trace = createAcpTrace(
    environment.BOTTEGA_ACP_TRACE,
    runId,
    0,
    argv[0]!,
    argv.slice(1),
    worktree,
    false,
  )
  const fake = scriptedTransport([
    { kind: 'stdout', chunk: 'fixture complete' },
    { kind: 'completed', output: 'fixture complete' },
  ])

  try {
    const handle = await fake.transport.start({
      agent: claudeCodeAgent,
      cwd: worktree,
      env: environment,
      prompt,
      outPath: outputPath,
      startedAt: 0,
    })
    trace?.marker('handshake.before', { stage: 'session/new' })
    await fake.transport.prompt(handle, prompt)
    await handle.collect()
    trace?.marker('handshake.after', { stage: 'session/new' })
    writeAcpFile({
      writingAcp: false,
      worktree,
      scratch,
      path: join(scratch, 'reply.json'),
      content: reply,
    })

    expect(environment[CLAUDE_OAUTH_ENV_NAME]).toBe(token)
    expect(argv).not.toContain(token)
    expect(readFileSync(promptPath, 'utf8')).toBe(prompt)
    expect(readFileSync(outputPath, 'utf8')).toBe('fixture complete')
    expect(readFileSync(join(scratch, 'reply.json'), 'utf8')).toBe(reply)
    const writtenFiles = readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
    expect(writtenFiles.some((path) => path.endsWith('.acp-trace.jsonl'))).toBe(true)
    for (const path of writtenFiles) expect(readFileSync(path, 'utf8')).not.toContain(token)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
