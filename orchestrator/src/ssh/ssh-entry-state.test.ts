import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { STATE_HOME_ENV } from '../../../shared/state-directory.ts'
import { readRememberedSshHosts, writeRememberedSshHosts } from './ssh-entry-state.ts'

test('malformed remembered host state is refused instead of disabling rollback checks', () => {
  const root = mkdtempSync(join(tmpdir(), `${PLATFORM_SLUG}-ssh-state-`))
  try {
    mkdirSync(join(root, 'ssh'))
    writeFileSync(
      join(root, 'ssh', 'accepted-hosts.json'),
      JSON.stringify({
        '01990000-0000-7000-8000-000000000101': {
          contentHash: 'A'.repeat(43),
        },
      }),
    )
    expect(() => readRememberedSshHosts({ [STATE_HOME_ENV]: root })).toThrow(
      'cannot read remembered SSH host state',
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('remembered host state round trips and a second write replaces the first', () => {
  const root = mkdtempSync(join(tmpdir(), `${PLATFORM_SLUG}-ssh-state-`))
  const env = { [STATE_HOME_ENV]: root }
  const first = {
    '01990000-0000-7000-8000-000000000101': {
      signedAt: 100,
      contentHash: 'A'.repeat(43),
    },
  }
  const second = {
    '01990000-0000-7000-8000-000000000102': {
      signedAt: 200,
      contentHash: 'B'.repeat(43),
    },
  }
  try {
    writeRememberedSshHosts(first, env)
    expect(readRememberedSshHosts(env)).toEqual(first)
    writeRememberedSshHosts(second, env)
    expect(readRememberedSshHosts(env)).toEqual(second)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
