import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { protectSshTargets, sshDenyWritePaths, sshLinkTargets } from './ssh-protected-paths.ts'

test('SSH link targets remain protected when inside a writable root', () => {
  const home = mkdtempSync(join(tmpdir(), 'protected-ssh-'))
  try {
    const directory = join(home, '.ssh')
    const writable = join(realpathSync(home), 'tree')
    mkdirSync(directory)
    mkdirSync(writable)
    const config = join(writable, 'config-target')
    const key = join(writable, 'key-target')
    writeFileSync(config, 'fixture')
    writeFileSync(key, 'fixture')
    symlinkSync(config, join(directory, 'config'))
    symlinkSync(key, join(directory, 'machines_ed25519'))
    const profile = protectSshTargets(home, {
      denyRead: [directory],
      denyWrite: sshDenyWritePaths(home),
      allowWithinDeny: [writable],
      allowWrite: [writable],
    })
    expect(profile.denyRead).toContain(key)
    expect(profile.denyWrite).toEqual(expect.arrayContaining([config, key]))
    expect(sshLinkTargets(home)).toEqual([config, key])
    expect(profile.allowWithinDeny).not.toContain(writable)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('SSH files that are not links add nothing beyond the denied folder', () => {
  const home = mkdtempSync(join(tmpdir(), 'plain-ssh-'))
  try {
    mkdirSync(join(home, '.ssh'))
    writeFileSync(join(home, '.ssh', 'config'), 'fixture')
    expect(sshLinkTargets(home)).toEqual([])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
