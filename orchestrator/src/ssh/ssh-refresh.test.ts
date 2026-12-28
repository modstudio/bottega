import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { STATE_HOME_ENV } from '../../../shared/state-directory.ts'
import type { ListedSshHost } from './ssh-list.ts'
import { refreshSshFiles } from './ssh-refresh.ts'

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
