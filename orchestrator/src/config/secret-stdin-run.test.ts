import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { HostedSecretError } from '../../../shared/hosted-secrets.ts'
import { runWithSecretOnStdin, type SecretStdinSpawn } from './secret-stdin-run.ts'

test('a named secret reaches the child only on stdin and is masked from captured output', async () => {
  const token = 'fixture-neutral-token-2707'
  const writes: string[] = []
  let capturedArgv: readonly string[] = []
  const spawn: SecretStdinSpawn = async (argv, stdin) => {
    capturedArgv = argv
    writes.push(stdin)
    return { exitCode: 0, stdout: `accepted ${token}`, stderr: `screened ${token}` }
  }

  const result = await runWithSecretOnStdin(
    'fixture-token',
    ['gh', 'auth', 'login', '--hostname', 'github.com', '--with-token'],
    spawn,
    async () => ({ values: { 'fixture-token': token }, sealedEmpty: [] }),
  )

  expect(capturedArgv).toEqual(['gh', 'auth', 'login', '--hostname', 'github.com', '--with-token'])
  expect(JSON.stringify(capturedArgv)).not.toContain(token)
  expect(writes).toEqual([`${token}\n`])
  expect(result).toEqual({
    exitCode: 0,
    stdout: 'accepted [secret]',
    stderr: 'screened [secret]',
  })
  expect(JSON.stringify(result)).not.toContain(token)
})

test('an unresolved name refuses with the exact storage remedy without spawning', async () => {
  let spawned = false
  await expect(
    runWithSecretOnStdin(
      'fixture-token',
      ['gh'],
      async () => {
        spawned = true
        throw new Error('unreachable')
      },
      async () => ({ values: {}, sealedEmpty: [] }),
    ),
  ).rejects.toThrow(
    `fixture-token does not resolve; run ${PLATFORM_SLUG} machine config secret set fixture-token`,
  )
  expect(spawned).toBeFalse()
})

test('an unreadable hosted secret refuses with its clearing remedy without spawning', async () => {
  let spawned = false
  await expect(
    runWithSecretOnStdin(
      'fixture-token',
      ['gh'],
      async () => {
        spawned = true
        throw new Error('unreachable')
      },
      async () => {
        throw new HostedSecretError('fixture-token', 'untrusted-sender')
      },
    ),
  ).rejects.toThrow('cleared by:')
  expect(spawned).toBeFalse()
})
