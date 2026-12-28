import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { STATE_HOME_ENV } from '../../../shared/state-directory.ts'
import type { ListedSshHost } from './ssh-list.ts'
import { bestEffortRefreshSshFiles, refreshSshFiles } from './ssh-refresh.ts'

test('a second refresh skips and a refused record leaves every file unchanged', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ssh-refresh-'))
  try {
    const env = { HOME: home, [STATE_HOME_ENV]: join(home, 'state') }
    const directory = join(home, '.ssh')
    mkdirSync(directory)
    const files = [
      'config',
      'authorized_keys',
      `${PLATFORM_SLUG}_hosts`,
      `known_hosts_${PLATFORM_SLUG}`,
    ]
    for (const name of files) writeFileSync(join(directory, name), name)
    const pending = Promise.withResolvers<ListedSshHost[]>()
    const options = {
      env,
      list: () => pending.promise,
      identity: () => ({ id: 'local', user: 'operator' }),
    }
    const refresh = refreshSshFiles(options)
    expect(await refreshSshFiles(options)).toEqual({ status: 'busy' })
    pending.resolve([
      {
        status: 'refused',
        id: 'peer',
        name: 'remote',
        machineId: null,
        reason: 'invalid-signature',
      },
    ])
    await expect(refresh).rejects.toThrow('remote refused: invalid-signature')
    for (const name of files) expect(readFileSync(join(directory, name), 'utf8')).toBe(name)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('the scheduled refresh reports a failure and stays quiet about a standing condition', async () => {
  const standing = async () => ({
    status: 'refreshed' as const,
    collisions: ['example-peer'],
    omitted: [],
  })
  const failing = async () => {
    throw new Error('record unreachable')
  }
  const run = (refresh: typeof standing | typeof failing, failuresOnly: boolean) =>
    bestEffortRefreshSshFiles({ sessionPresent: true, failuresOnly, refresh })
  expect(await run(standing, false)).toContain('hand-written entries kept for example-peer')
  expect(await run(standing, true)).toBeNull()
  expect(await run(failing, true)).toContain('record unreachable')
})
