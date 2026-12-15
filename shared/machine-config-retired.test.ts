import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CONFIG_HOME_ENV } from './config-directory.ts'
import {
  MACHINE_CONFIG,
  resolveMachineValue,
  setMachineValue,
} from './machine-config.ts'

test('a retired key warns as retired and the next write removes it', () => {
  const root = mkdtempSync(join(tmpdir(), 'machine-config-retired-'))
  const config = join(root, 'config')
  const file = join(config, 'machine.toml')
  const env = { [CONFIG_HOME_ENV]: config }
  const warnings: string[] = []
  try {
    mkdirSync(config)
    writeFileSync(file, '[refusal]\nbypass-default = true\n[hub]\nport = 8000\n')
    expect(
      resolveMachineValue(
        MACHINE_CONFIG,
        env,
        { refusal: { 'bypass-default': true }, hub: { port: 8000 } },
        'hub.port',
        file,
        (warning) => warnings.push(warning),
        new Set(),
      ).value,
    ).toBe(8000)
    expect(warnings.join('')).toContain('ignoring retired key refusal.bypass-default')

    setMachineValue('hub.port', '9000', env)
    expect(readFileSync(file, 'utf8')).not.toContain('bypass-default')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
