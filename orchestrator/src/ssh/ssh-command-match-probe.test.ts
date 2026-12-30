import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sshSupportsCommandMatch } from './ssh-command-match-probe.ts'

test('probes the local client with an isolated config and falls back on refusal or a missing client', () => {
  const directory = mkdtempSync(join(tmpdir(), 'ssh-match-client-'))
  const ssh = join(directory, 'ssh')
  const env = { PATH: directory }
  try {
    expect(sshSupportsCommandMatch(env)).toBe(false)
    writeFileSync(ssh, '#!/bin/sh\nexit 255\n', { mode: 0o700 })
    expect(sshSupportsCommandMatch(env)).toBe(false)
    writeFileSync(
      ssh,
      '#!/bin/sh\n[ "$1 $2" = "-G -F" ] && [ "$(/bin/cat "$3")" = \'Match !command ".mutagen/agents/*/mutagen-agent*"\' ]\n',
    )
    expect(sshSupportsCommandMatch(env)).toBe(true)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
