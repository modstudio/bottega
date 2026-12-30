import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CONFIG_HOME_ENV } from './config-directory.ts'
import {
  MACHINE_CONFIG,
  removeRetiredMachineConfigKeys,
  resolveMachineValue,
  setMachineValue,
} from './machine-config.ts'

test('removing retired keys does not create an absent machine.toml', () => {
  const root = mkdtempSync(join(tmpdir(), 'machine-config-retired-'))
  const config = join(root, 'config')
  const file = join(config, 'machine.toml')
  try {
    expect(removeRetiredMachineConfigKeys({ [CONFIG_HOME_ENV]: config })).toEqual([])
    expect(existsSync(file)).toBeFalse()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('removing retired keys leaves an unchanged machine.toml untouched', () => {
  const root = mkdtempSync(join(tmpdir(), 'machine-config-retired-'))
  const config = join(root, 'config')
  const file = join(config, 'machine.toml')
  const text = '# keep these bytes\n[hub]\nport = 8000\n'
  try {
    mkdirSync(config)
    writeFileSync(file, text)
    const fixedTime = new Date('2020-01-02T03:04:05.000Z')
    utimesSync(file, fixedTime, fixedTime)
    const mtime = statSync(file).mtimeMs

    expect(removeRetiredMachineConfigKeys({ [CONFIG_HOME_ENV]: config })).toEqual([])
    expect(readFileSync(file, 'utf8')).toBe(text)
    expect(statSync(file).mtimeMs).toBe(mtime)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a retired key warns as retired and the next write removes it', () => {
  const root = mkdtempSync(join(tmpdir(), 'machine-config-retired-'))
  const config = join(root, 'config')
  const file = join(config, 'machine.toml')
  const env = { [CONFIG_HOME_ENV]: config }
  const warnings: string[] = []
  try {
    mkdirSync(config)
    writeFileSync(
      file,
      '[refusal]\nbypass-default = true\n[machine]\nbrowser_host = "old-host"\n[machine.wake]\nssh_hosts = "old=box"\n[hub]\nport = 8000\n',
    )
    expect(
      resolveMachineValue(
        MACHINE_CONFIG,
        env,
        {
          refusal: { 'bypass-default': true },
          machine: { browser_host: 'old-host', wake: { ssh_hosts: 'old=box' } },
          hub: { port: 8000 },
        },
        'hub.port',
        file,
        (warning) => warnings.push(warning),
        new Set(),
      ).value,
    ).toBe(8000)
    expect(warnings.join('')).toContain('ignoring retired key refusal.bypass-default')
    expect(warnings.join('')).toContain('ignoring retired key machine.browser_host')

    expect(warnings.join('')).toContain('ignoring retired key machine.wake.ssh_hosts')

    setMachineValue('hub.port', '9000', env)
    expect(readFileSync(file, 'utf8')).not.toContain('bypass-default')
    expect(readFileSync(file, 'utf8')).not.toContain('browser_host')
    expect(readFileSync(file, 'utf8')).not.toContain('ssh_hosts')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
