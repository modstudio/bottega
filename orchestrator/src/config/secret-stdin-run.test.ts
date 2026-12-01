import { expect, test } from 'bun:test'
import { runWithSecretOnStdin, type SecretStdinSpawn } from './secret-stdin-run.ts'

const stream = (value: string): ReadableStream<Uint8Array> =>
  new Response(value).body as ReadableStream<Uint8Array>

test('a named secret reaches the child only on stdin and is masked from captured output', async () => {
  const token = 'fixture-github-token-2707'
  const writes: string[] = []
  let closed = false
  let capturedArgv: readonly string[] = []
  const spawn: SecretStdinSpawn = (argv) => {
    capturedArgv = argv
    return {
      stdin: {
        write: (value) => writes.push(value),
        end: () => {
          closed = true
        },
      },
      stdout: stream(`accepted ${token}`),
      stderr: stream(`screened ${token}`),
      exited: Promise.resolve(0),
    }
  }

  const result = await runWithSecretOnStdin(
    'github-token',
    ['gh', 'auth', 'login', '--hostname', 'github.com', '--with-token'],
    spawn,
    async () => ({ values: { 'github-token': token }, sealedEmpty: [] }),
  )

  expect(capturedArgv).toEqual(['gh', 'auth', 'login', '--hostname', 'github.com', '--with-token'])
  expect(JSON.stringify(capturedArgv)).not.toContain(token)
  expect(writes).toEqual([`${token}\n`])
  expect(closed).toBeTrue()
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
      'github-token',
      ['gh'],
      () => {
        spawned = true
        throw new Error('unreachable')
      },
      async () => ({ values: {}, sealedEmpty: [] }),
    ),
  ).rejects.toThrow(
    'github-token does not resolve; run bottega machine config secret set github-token',
  )
  expect(spawned).toBeFalse()
})
