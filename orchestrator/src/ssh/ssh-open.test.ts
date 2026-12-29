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

test('open wakes the metadata UUID before SSH and returns SSH status when wake fails', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ssh-open-wake-'))
  try {
    const directory = join(home, '.ssh')
    const calls = join(home, 'calls')
    const bin = join(home, 'fixture-cli')
    const id = '10000000-0000-4000-8000-000000000021'
    mkdirSync(directory)
    writeFileSync(
      join(directory, `${PLATFORM_SLUG}_hosts`),
      [
        hostsHeader,
        metadataLine('local-box', [
          { name: 'example-peer', wakeMachineId: id, logins: [{ user: 'demo', kind: 'external' }] },
        ]),
        'Host example-peer',
      ].join('\n'),
    )
    writeFileSync(bin, '#!/bin/sh\nprintf "wake %s\\n" "$*" >> "$CALLS"\nexit 1\n', { mode: 0o700 })
    writeFileSync(join(home, 'ssh'), '#!/bin/sh\nprintf "ssh\\n" >> "$CALLS"\nexit 17\n', {
      mode: 0o700,
    })
    expect(await openSsh('example-peer', [], { HOME: home, PATH: home, CALLS: calls }, bin)).toBe(
      17,
    )
    expect(readFileSync(calls, 'utf8')).toBe(`wake machine wake ${id} --quiet\nssh\n`)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
