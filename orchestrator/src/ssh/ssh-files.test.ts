import { expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { snapshotSshFile, writeSshFiles } from './ssh-files.ts'
import { planSshBlock } from './ssh-render.ts'

test('refresh preserves handwritten bytes, mode and symlink and backs up the original once', () => {
  const home = mkdtempSync(join(tmpdir(), 'ssh-files-'))
  try {
    const ssh = join(home, '.ssh')
    mkdirSync(ssh)
    const target = join(home, 'personal-config')
    const config = join(ssh, 'config')
    const authorized = join(ssh, 'authorized_keys')
    const manualConfig = Buffer.from('  Host sample\r\n\tHostName 192.0.2.7')
    const manualKeys = Buffer.from('# odd comment \xff\r\nssh-ed25519 AAAA', 'latin1')
    writeFileSync(target, manualConfig, { mode: 0o640 })
    writeFileSync(authorized, manualKeys)
    symlinkSync(target, config)
    for (const value of ['one', 'two']) {
      const configBefore = snapshotSshFile(config)
      const keysBefore = snapshotSshFile(authorized)
      writeSshFiles([
        {
          ...configBefore,
          next: planSshBlock(configBefore.text, config, `# ${value}`, 'top'),
          backup: true,
        },
        {
          ...keysBefore,
          next: planSshBlock(keysBefore.text, authorized, `# ${value}`, 'bottom'),
          backup: true,
        },
      ])
      expect(readFileSync(config).subarray(-manualConfig.length)).toEqual(manualConfig)
      expect(readFileSync(authorized).subarray(0, manualKeys.length)).toEqual(manualKeys)
      expect(readlinkSync(config)).toBe(target)
      expect(statSync(target).mode & 0o777).toBe(0o640)
    }
    expect(readFileSync(`${config}.${PLATFORM_SLUG}-backup`)).toEqual(manualConfig)
    expect(statSync(`${config}.${PLATFORM_SLUG}-backup`).mode & 0o777).toBe(0o600)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('planning the same block again changes nothing, whatever surrounds it', () => {
  for (const manual of ['', 'Host sample', 'Host sample\n', '\r\nHost sample\r\n\n\n'])
    for (const placement of ['top', 'bottom'] as const) {
      const once = planSshBlock(manual, 'config', '# managed', placement)
      expect(planSshBlock(once, 'config', '# managed', placement)).toBe(once)
    }
})

test('a later write failure restores earlier content and mode changes', () => {
  const home = mkdtempSync(join(tmpdir(), 'ssh-rollback-'))
  try {
    const modes = join(home, 'modes')
    const contents = join(home, 'contents')
    writeFileSync(modes, 'same', { mode: 0o640 })
    writeFileSync(contents, 'before', { mode: 0o640 })
    const changes = [
      { ...snapshotSshFile(modes), next: 'same', ownerOnly: true },
      { ...snapshotSshFile(contents), next: 'after' },
      { ...snapshotSshFile(join(home, 'missing-parent', 'file')), next: 'fails' },
    ]
    expect(() => writeSshFiles(changes)).toThrow('ENOENT')
    expect(readFileSync(contents, 'utf8')).toBe('before')
    expect(statSync(modes).mode & 0o777).toBe(0o640)
    expect(statSync(contents).mode & 0o777).toBe(0o640)
    const before = statSync(modes)
    writeSshFiles([changes[0]!])
    expect(statSync(modes).mode & 0o777).toBe(0o600)
    expect(statSync(modes).ino).toBe(before.ino)
    expect(statSync(modes).mtimeMs).toBe(before.mtimeMs)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('an unclosed or repeated managed block names the file and opening lines', () => {
  const opening = `# >>> ${PLATFORM_SLUG} ssh`
  const closing = `# <<< ${PLATFORM_SLUG} ssh`
  expect(() => planSshBlock(`manual\r\n${opening}`, 'config', 'new', 'top')).toThrow(
    'config: managed block opening on line 2',
  )
  const repeated = [opening, closing, opening, closing].join('\n')
  expect(() => planSshBlock(repeated, 'authorized_keys', 'new', 'bottom')).toThrow(
    'authorized_keys: more than one managed block opens on lines 1, 3',
  )
})
