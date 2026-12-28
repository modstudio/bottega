import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { openSsh } from './ssh-open.ts'
import { hostsHeader, metadataLine } from './ssh-open-policy.ts'

test('offline open passes literal argv to stock SSH and returns its status', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ssh-open-'))
  try {
    const directory = join(home, '.ssh')
    const argvFile = join(home, 'argv')
    mkdirSync(directory)
    const path = join(directory, `${PLATFORM_SLUG}_hosts`)
    writeFileSync(
      path,
      [
        hostsHeader,
        metadataLine('local-box', [
          { name: 'example-peer', logins: [{ user: 'demo', kind: 'external' }] },
        ]),
        'Host example-peer',
      ].join('\n'),
    )
    writeFileSync(
      join(home, 'ssh'),
      '#!/bin/sh\nprintf "%s\\n" "$@" > "$TEST_SSH_ARGV"\nexit 7\n',
      { mode: 0o700 },
    )
    const env = { HOME: home, PATH: home, TEST_SSH_ARGV: argvFile }
    expect(await openSsh('demo@example-peer', ['echo', "a'b", '$HOME'], env)).toBe(7)
    expect(readFileSync(argvFile, 'utf8').split('\n')).toEqual([
      '-F',
      path,
      '--',
      'demo@example-peer',
      "'echo' 'a'\\''b' '$HOME'",
      '',
    ])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
