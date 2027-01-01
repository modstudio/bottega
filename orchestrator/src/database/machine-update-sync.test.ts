import { expect, test } from 'bun:test'
import { UPDATE_SYNC_EXIT_CODE, verifyMachineUpdateSync } from './machine-update-sync.ts'

const start = Date.parse('2026-11-01T12:00:00.000Z')

function verify(options: {
  hosted?: boolean
  hasSession?: boolean
  reachable?: boolean
  watcher?: boolean
  currentRevision?: boolean
  fail?: boolean
  fresh?: boolean
  quarantinedRows?: number
}) {
  let now = start + 1
  const output: string[] = []
  const commands: string[] = []
  const run = verifyMachineUpdateSync({ log: (line) => output.push(line) }, '/installed', start, {
    hostedUrl: () => (options.hosted === false ? undefined : 'https://hub.example.test'),
    hasSession: () => options.hasSession ?? true,
    reachable: async () => options.reachable ?? true,
    now: () => now,
    sleep: async (ms) => {
      now += ms
    },
    command: async ([, verb]) => {
      commands.push(verb!)
      const observed = new Date(options.fresh === false ? start - 1 : start + 1).toISOString()
      const value =
        verb === 'lease'
          ? {
              expectedCollectors: ['hosted changes'],
              watcher: options.watcher ? { holder: 'collect:12' } : null,
              revision: options.watcher
                ? { current: options.currentRevision ?? true, startedAt: observed }
                : null,
            }
          : [
              {
                source: 'hosted changes',
                status: options.fail ? 'failing' : 'current',
                lastSuccessAt: options.fail ? null : observed,
                lastErrorAt: options.fail ? observed : null,
                lastError: options.fail ? 'read failed' : null,
                quarantinedRows: options.quarantinedRows ?? 0,
              },
            ]
      return { exitCode: 0, stdout: JSON.stringify(value), stderr: '' }
    },
  })
  return { run, output, commands }
}

test('standalone verification runs the full pass and reports success', async () => {
  const { run, output, commands } = verify({})
  await run
  expect(commands).toContain('pull')
  expect(output).toEqual(['Sync checked. All collectors are working.'])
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
    const { run, commands, output } = verify({ watcher: true, fresh: false, fail })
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
    expect(output.filter((line) => line.startsWith('Waiting'))).toHaveLength(5)
  },
)

test('fresh readings from an old watcher do not prove the installed code', async () => {
  const { run, commands, output } = verify({ watcher: true, currentRevision: false })
  await run
  expect(commands).not.toContain('pull')
  expect(output.at(-1)).toContain('hosted changes: not checked yet')
})
