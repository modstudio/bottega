import { expect, spyOn, test } from 'bun:test'
import { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { withRequestedSpace } from '../../../shared/command-space.ts'
import {
  installRecordSessionRunner,
  memoryRecordSession,
} from '../../test/fixtures/record-session.ts'
import { register } from './config.ts'
import { drainStdout } from './support.ts'

async function runRetiredConfig(argv: readonly string[]): Promise<void> {
  const program = new Command().enablePositionalOptions().exitOverride()
  register(program, 'machine-config')
  await program.parseAsync(['machine-config', ...argv], { from: 'user' })
}

test.each([
  {
    verb: 'get',
    argv: ['get', 'hub.url', '--machine'],
    remedy: `${PLATFORM_SLUG} config get <key>`,
  },
  {
    verb: 'set',
    argv: ['set', 'hub.url', 'https://hub.example.test', '--machine'],
    remedy: `${PLATFORM_SLUG} config set <key> <value>`,
  },
  {
    verb: 'list',
    argv: ['list', '--machine'],
    remedy: `${PLATFORM_SLUG} config list --machine`,
  },
  {
    verb: 'delete',
    argv: ['delete', 'hub.url', '--machine'],
    remedy: `${PLATFORM_SLUG} config delete <key>`,
  },
])('machine config $verb exits non-zero and names its config replacement', async (fixture) => {
  await expect(runRetiredConfig(fixture.argv)).rejects.toThrow(
    `${PLATFORM_SLUG} machine config ${fixture.verb} is retired; use ${fixture.remedy}`,
  )
})

test('machine config secret subgroup is absent', async () => {
  await expect(runRetiredConfig(['secret'])).rejects.toThrow("unknown command 'secret'")
})

test('machine config list without --machine names the unscoped replacement', async () => {
  await expect(runRetiredConfig(['list'])).rejects.toThrow(
    `${PLATFORM_SLUG} machine config list is retired; use ${PLATFORM_SLUG} config list`,
  )
})

test('machine credentials shows credential times and preserves the JSON array', async () => {
  const credentials = [
    {
      id: 'credential-a',
      name: 'machine:fixture-machine',
      machineId: 'fixture-machine',
      start: 'btg_fixture',
      createdAt: '2026-12-01T12:00:00.000Z',
      lastRequest: '2026-12-02T03:04:05.000Z',
    },
  ]
  const previousFetch = globalThis.fetch
  const previousRecordApi = process.env.BOTTEGA_RECORD_API_URL
  const originalWrite = process.stdout.write
  const session = memoryRecordSession()
  const stdout: string[] = []
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  session.setToken('fixture-token')
  installRecordSessionRunner(session.runner)
  globalThis.fetch = (async () => Response.json({ credentials })) as unknown as typeof fetch
  process.stdout.write = ((value: unknown, encodingOrCallback?: unknown, callback?: unknown) => {
    stdout.push(String(value))
    const done = typeof encodingOrCallback === 'function' ? encodingOrCallback : callback
    if (typeof done === 'function') done()
    return true
  }) as typeof process.stdout.write

  try {
    const humanProgram = new Command().enablePositionalOptions().exitOverride()
    register(humanProgram)
    await humanProgram.parseAsync(['config', 'machine', 'credentials'], { from: 'user' })
    await drainStdout()
    expect(stdout.join('')).toBe(
      'machine:fixture-machine\tbtg_fixture\t2026-12-01T12:00:00.000Z\t2026-12-02T03:04:05.000Z\n',
    )

    stdout.length = 0
    const jsonProgram = new Command().enablePositionalOptions().exitOverride()
    register(jsonProgram)
    await jsonProgram.parseAsync(['config', 'machine', 'credentials', '--json'], { from: 'user' })
    await drainStdout()
    expect(JSON.parse(stdout.join(''))).toEqual(credentials)
  } finally {
    process.stdout.write = originalWrite
    globalThis.fetch = previousFetch
    installRecordSessionRunner(null)
    if (previousRecordApi === undefined) delete process.env.BOTTEGA_RECORD_API_URL
    else process.env.BOTTEGA_RECORD_API_URL = previousRecordApi
  }
})

test('named-space credentials refuse an older server before listing', async () => {
  const calls: string[] = []
  const session = memoryRecordSession()
  session.setToken('fixture-token')
  installRecordSessionRunner(session.runner)
  const previousRecordApi = process.env.BOTTEGA_RECORD_API_URL
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  const fetchFixture = async (input: Parameters<typeof fetch>[0]) => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname
    calls.push(path)
    if (path === '/v1/whoami')
      return Response.json({
        user: { id: 'user-id' },
        activeSpaceId: 'active-space',
        memberships: [{ space_id: 'target-space', slug: 'target', permission: 'write' }],
      })
    return Response.json({ credentials: [] })
  }
  const transport = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(fetchFixture, { preconnect: globalThis.fetch.preconnect }),
  )
  try {
    const program = new Command().enablePositionalOptions().exitOverride()
    register(program)
    const listing = withRequestedSpace('target', () =>
      program.parseAsync(['config', 'machine', 'credentials'], { from: 'user' }),
    )
    await expect(listing).rejects.toThrow('the record server must be updated')
    expect(calls).toEqual(['/v1/whoami'])
  } finally {
    transport.mockRestore()
    installRecordSessionRunner(null)
    if (previousRecordApi === undefined) delete process.env.BOTTEGA_RECORD_API_URL
    else process.env.BOTTEGA_RECORD_API_URL = previousRecordApi
  }
})
