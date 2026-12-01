import { expect, test } from 'bun:test'
import { ConfigClientError } from '../../../shared/config-client.ts'
import { HostedSecretError } from '../../../shared/hosted-secrets.ts'
import type { Agent } from '../agent/agents.ts'
import { CLAUDE_OAUTH_SECRET_NAME } from '../agent/claude-oauth-token.ts'
import { resolveRunLaunchEnvironment } from './run-launch-environment.ts'

const token = 'fake_claude_oauth_token'
const agent = (name: string, harness: string): Agent =>
  ({ name, harness, bin: harness, argv: () => [harness, 'fixture-prompt'] }) as unknown as Agent

async function launchAtCredentialSeam(
  selected: Agent,
  resolveSecret: NonNullable<
    Parameters<typeof resolveRunLaunchEnvironment>[3]
  >['resolveSecret'],
  spawned: Array<{ argv: string[]; environment: Record<string, string> }>,
) {
  const environment = await resolveRunLaunchEnvironment(selected, {}, async () => ({}), {
    resolveSecret,
    claudeResolutionOptions: { sleep: async () => expect.unreachable() },
  })
  const argv = selected.argv({} as never)
  spawned.push({ argv, environment })
}

test('the launch seam carries the OAuth token only in a claude-code child environment', async () => {
  const spawned: Array<{ argv: string[]; environment: Record<string, string> }> = []
  const resolveSecret = async () => ({ [CLAUDE_OAUTH_SECRET_NAME]: token })

  await launchAtCredentialSeam(agent('claude', 'claude-code'), resolveSecret, spawned)
  await launchAtCredentialSeam(agent('codex', 'codex'), resolveSecret, spawned)

  expect(spawned).toEqual([
    {
      argv: ['claude-code', 'fixture-prompt'],
      environment: { CLAUDE_CODE_OAUTH_TOKEN: token },
    },
    { argv: ['codex', 'fixture-prompt'], environment: {} },
  ])
  for (const launch of spawned) expect(launch.argv).not.toContain(token)
})

test('an unreadable OAuth token refuses at the launch seam before spawn', async () => {
  const spawned: Array<{ argv: string[]; environment: Record<string, string> }> = []
  const unreadable = new HostedSecretError(
    CLAUDE_OAUTH_SECRET_NAME,
    'hosted-failure',
    new ConfigClientError('response', '/v1/config/secrets/claude-oauth-token', 403),
  )

  await expect(
    launchAtCredentialSeam(
      agent('claude', 'claude-code'),
      async () => {
        throw unreadable
      },
      spawned,
    ),
  ).rejects.toThrow('cleared by: restore hosted secret access, then retry')
  expect(spawned).toEqual([])
})
