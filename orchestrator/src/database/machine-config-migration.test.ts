import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { CONFIG_HOME_ENV } from '../../../shared/config-directory.ts'
import { readMachineFileValue, setMachineValue } from '../../../shared/machine-config.ts'
import { migrateRetiredMachineConfiguration } from './machine-config-migration.ts'

function fixture(): {
  root: string
  env: Record<string, string>
  path: string
  output: string[]
} {
  const root = mkdtempSync(join(tmpdir(), 'machine-config-migration-'))
  const config = join(root, 'config')
  mkdirSync(config)
  return {
    root,
    env: { [CONFIG_HOME_ENV]: config },
    path: join(config, `${PLATFORM_SLUG}.env`),
    output: [],
  }
}

test('moves an unset registry variable into machine.toml and removes the env file', () => {
  const item = fixture()
  try {
    writeFileSync(item.path, 'BOTTEGA_RECORD_API_URL=https://record.example.test\n')
    migrateRetiredMachineConfiguration({ log: (line) => item.output.push(line) }, item.env)
    expect(readMachineFileValue('record.api_url', item.env)).toBe('https://record.example.test')
    expect(existsSync(item.path)).toBeFalse()
  } finally {
    rmSync(item.root, { recursive: true, force: true })
  }
})

test('moves a retired model-host variable into machine.toml and removes the env file', () => {
  const item = fixture()
  try {
    writeFileSync(item.path, 'BOTTEGA_LOCAL_BASE_URL=https://model.example.test\n')
    migrateRetiredMachineConfiguration({ log: (line) => item.output.push(line) }, item.env)
    expect(readMachineFileValue('model_host.url', item.env)).toBe('https://model.example.test')
    expect(existsSync(item.path)).toBeFalse()
    expect(item.output.join('\n')).not.toContain('https://model.example.test')
  } finally {
    rmSync(item.root, { recursive: true, force: true })
  }
})

test('drops a registry variable that matches machine.toml', () => {
  const item = fixture()
  try {
    setMachineValue('hub.url', 'https://hub.example.test', item.env)
    writeFileSync(item.path, 'BOTTEGA_HOSTED_URL=https://hub.example.test\n')
    migrateRetiredMachineConfiguration({ log: (line) => item.output.push(line) }, item.env)
    expect(existsSync(item.path)).toBeFalse()
    expect(item.output.some((line) => line.includes('matches machine config'))).toBeTrue()
  } finally {
    rmSync(item.root, { recursive: true, force: true })
  }
})

test('a conflict leaves the env file and machine.toml byte-for-byte unchanged', () => {
  const item = fixture()
  try {
    setMachineValue('hub.url', 'https://stored.example.test', item.env)
    const machinePath = join(item.path, '..', 'machine.toml')
    const machineBefore = readFileSync(machinePath, 'utf8')
    const envBefore =
      'BOTTEGA_RECORD_API_URL=https://record.example.test\r\nBOTTEGA_HOSTED_URL=https://other.example.test\r\n'
    writeFileSync(item.path, envBefore)
    expect(() =>
      migrateRetiredMachineConfiguration({ log: (line) => item.output.push(line) }, item.env),
    ).toThrow('line 2 BOTTEGA_HOSTED_URL')
    expect(readFileSync(item.path, 'utf8')).toBe(envBefore)
    expect(readFileSync(machinePath, 'utf8')).toBe(machineBefore)
    expect(readMachineFileValue('record.api_url', item.env)).toBeUndefined()
    expect(item.output.join('\n')).not.toContain('https://other.example.test')
  } finally {
    rmSync(item.root, { recursive: true, force: true })
  }
})

test('reports and drops an unmapped line without printing its value', () => {
  const item = fixture()
  try {
    writeFileSync(item.path, 'UNMAPPED_ENDPOINT=https://unused.example.test\n')
    migrateRetiredMachineConfiguration({ log: (line) => item.output.push(line) }, item.env)
    expect(item.output).toContain('dropped unmapped environment variable UNMAPPED_ENDPOINT')
    expect(item.output.join('\n')).not.toContain('https://unused.example.test')
    expect(existsSync(item.path)).toBeFalse()
  } finally {
    rmSync(item.root, { recursive: true, force: true })
  }
})
