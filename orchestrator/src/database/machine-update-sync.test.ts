import { expect, test } from 'bun:test'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { RecordApiRequestError } from '../record/record-api-client.ts'
import { UPDATE_SYNC_EXIT_CODE, verifyMachineUpdateSync } from './machine-update-sync.ts'

const start = Date.parse('2026-11-01T12:00:00.000Z')

type VerifyOptions = {
  hosted?: boolean
  hasSession?: boolean
  reachable?: boolean
  useRecordApi?: boolean
  watcher?: boolean
  currentRevision?: boolean
  fail?: boolean
  fresh?: boolean
  omitLeg?: boolean
  invalidCount?: boolean
  invalidWatch?: boolean
  skippedTracker?: boolean
  quarantinedRows?: number
}

function leaseFixture(options: VerifyOptions, observed: string) {
  const watcher = options.watcher ? { holder: 'collect:12', ageSeconds: 0 } : null
  return {
    free: !watcher,
    holder: watcher?.holder ?? null,
    since: null,
    age: null,
    until: watcher ? start + 600_000 : null,
    expectedCollectors: options.skippedTracker
      ? ['hosted changes', 'tasks:ready']
      : ['hosted changes'],
    skippedCollectors: options.skippedTracker
      ? [{ project: 'missing', reason: 'credentials are missing' }]
      : [],
    watcher: options.invalidWatch ? 5 : watcher,
    revision: watcher ? { current: options.currentRevision ?? true, startedAt: observed } : null,
  }
}

function legsFixture(options: VerifyOptions, observed: string) {
  if (options.omitLeg) return []
  return [
    {
      source: 'hosted changes',
      status: options.fail ? 'failing' : 'current',
      lastSuccessAt: options.fail ? null : observed,
      lastErrorAt: options.fail ? observed : null,
      lastError: options.fail ? 'read failed' : null,
      failingSince: options.fail ? observed : null,
      ageMs: 0,
      oldestQuarantinedRow: null,
      quarantinedRows: options.invalidCount ? undefined : (options.quarantinedRows ?? 0),
    },
    ...(options.skippedTracker
      ? [
          {
            source: 'tasks:ready',
            status: 'current',
            lastSuccessAt: observed,
            lastErrorAt: null,
            lastError: null,
            failingSince: null,
            ageMs: 0,
          },
        ]
      : []),
  ]
}

function verify(options: VerifyOptions) {
  let now = start + 1
  const output: string[] = []
  const commands: string[] = []
  const progressAt: number[] = []
  const run = verifyMachineUpdateSync(
    {
      log: (line) => {
        output.push(line)
        if (line.startsWith('Waiting')) progressAt.push(now)
      },
    },
    '/installed',
    start,
    {
      hostedUrl: () => (options.hosted === false ? undefined : 'https://hub.example.test'),
      hasSession: () => options.hasSession ?? true,
      ...(options.useRecordApi ? {} : { reachable: async () => options.reachable ?? true }),
      now: () => now,
      sleep: async (ms) => {
        now += ms
      },
      command: async ([, verb]) => {
        commands.push(verb!)
        const observed = new Date(options.fresh === false ? start - 1 : start + 1).toISOString()
        const value =
          verb === 'lease' ? leaseFixture(options, observed) : legsFixture(options, observed)
        return { exitCode: 0, stdout: JSON.stringify(value), stderr: '' }
      },
    },
  )
  return { run, output, commands, progressAt }
}

test('standalone verification runs the full pass and reports success', async () => {
  const { run, output, commands } = verify({})
  await run
  expect(commands).toContain('pull')
  expect(output).toEqual(['Sync checked. All collectors are working.'])
})

test('verification reports a tracker without credentials and accepts its missing state', async () => {
  const { run, output } = verify({ skippedTracker: true })
  await run
  expect(output).toEqual([
    'Sync check skipped for missing. credentials are missing',
    'Sync checked. All collectors are working.',
  ])
})

test.each([{ fail: true }, { quarantinedRows: 2 }])(
  'unapplied sync work gives the sync-only exit %j',
  async (options) => {
    const { run } = verify(options)
    await expect(run).rejects.toMatchObject({
      exitCode: UPDATE_SYNC_EXIT_CODE,
      message: expect.stringContaining(
        options.fail ? 'hosted changes: read failed' : '2 rows set aside',
      ),
    })
  },
)

test.each([{ hasSession: false }, { hosted: false }, { reachable: false }])(
  'skip or unreachable checks never run collection %j',
  async (options) => {
    const { run, commands, output } = verify(options)
    await run
    expect(commands).toEqual([])
    expect(output.join()).toContain(options.reachable === false ? 'was not checked' : 'skipped')
  },
)

test('a restarted watcher supplies fresh results without a concurrent pull', async () => {
  const { run, commands, output } = verify({ watcher: true })
  await run
  expect(commands).not.toContain('pull')
  expect(output).toEqual(['Sync checked. All collectors are working.'])
})

test.each([false, true])(
  'a stale watcher result is named and preserves old failure %s',
  async (fail) => {
    const { run, commands, output, progressAt } = verify({ watcher: true, fresh: false, fail })
    if (fail) {
      await expect(run).rejects.toMatchObject({
        exitCode: UPDATE_SYNC_EXIT_CODE,
        message: expect.stringContaining('hosted changes: not checked yet, read failed'),
      })
    } else {
      await run
      expect(output.at(-1)).toContain('hosted changes: not checked yet')
    }
    expect(commands).not.toContain('pull')
    expect(progressAt.length).toBeGreaterThan(1)
    for (let index = 1; index < progressAt.length; index++) {
      expect(progressAt[index]! - progressAt[index - 1]!).toBeLessThanOrEqual(60_000)
    }
  },
)

test('fresh readings from an old watcher do not prove the installed code', async () => {
  const { run, commands, output } = verify({ watcher: true, currentRevision: false })
  await run
  expect(commands).not.toContain('pull')
  expect(output.at(-1)).toContain('hosted changes: not checked yet')
})

test.each([{ omitLeg: true }, { invalidCount: true }, { invalidWatch: true }])(
  'invalid or missing collection evidence fails and names the collector %j',
  async (options) => {
    const { run } = verify(options)
    await expect(run).rejects.toMatchObject({
      exitCode: UPDATE_SYNC_EXIT_CODE,
      message: expect.stringContaining('hosted changes'),
    })
  },
)

test.each(['refused', 'unreachable'] as const)(
  'whoami classifies a hosted record response as %s',
  async (kind) => {
    const client = createMemoryRecordApiClient()
    let reads = 0
    client.whoami = async () => {
      reads++
      throw new RecordApiRequestError('fixture response', kind)
    }
    installRecordApiClient(client)
    try {
      const { run, commands, output } = verify({ useRecordApi: true })
      await run
      expect(reads).toBe(1)
      if (kind === 'refused') expect(commands).toContain('pull')
      else expect(output.join()).toContain('Sync was not checked')
    } finally {
      installRecordApiClient(null)
    }
  },
)
