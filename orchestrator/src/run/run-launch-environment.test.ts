import { expect, test } from 'bun:test'
import { ConfigClientError } from '../../../shared/config-client.ts'
import { HostedSecretError } from '../../../shared/hosted-secrets.ts'
import { type AgentRow, rowAgent } from '../agent/agent-registry.ts'
import { CLAUDE_OAUTH_SECRET_NAME } from '../agent/claude-oauth-token.ts'
import { resolveAcpLaunchBin } from '../transport/transport.ts'
import { acpHarnessArgv } from '../transport/transport-acp.ts'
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
} satisfies AgentRow)

test('the launch environment merges inherited, endpoint, and OAuth values by precedence', async () => {
  const environment = await resolveRunLaunchEnvironment(
    claudeCodeAgent,
    { INHERITED_ONLY: 'inherited', PRECEDENCE: 'inherited' },
    async () => ({ ENDPOINT_ONLY: 'endpoint', PRECEDENCE: 'endpoint' }),
    { resolveSecret: async () => ({ [CLAUDE_OAUTH_SECRET_NAME]: token }) },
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
    CLAUDE_OAUTH_SECRET_NAME,
    'hosted-failure',
    new ConfigClientError('response', '/v1/config/secrets/claude-oauth-token', 403),
  )

  await expect(
    resolveRunLaunchEnvironment(claudeCodeAgent, {}, async () => ({}), {
      resolveSecret: async () => {
        throw unreadable
      },
      claudeResolutionOptions: { sleep: async () => expect.unreachable() },
    }),
  ).rejects.toThrow('cleared by: restore hosted secret access, then retry')
})
