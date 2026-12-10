import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { RECORD_API_ORIGIN } from './brand.ts'
import { CONFIG_HOME_ENV } from './config-directory.ts'
import { setMachineValue } from './machine-config.ts'
import { recordApiConfigured, resolveRecordApiUrl } from './record-api-url.ts'

test('the record endpoint resolves from machine config', () => {
  const root = mkdtempSync(join(tmpdir(), 'record-api-url-machine-'))
  try {
    const config = join(root, 'config')
    const environment = { [CONFIG_HOME_ENV]: config }
    setMachineValue('record.api_url', 'https://record.example.test', environment)

    expect(resolveRecordApiUrl(environment)).toBe('https://record.example.test')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the record endpoint falls back to the built-in hosted address', () => {
  const root = mkdtempSync(join(tmpdir(), 'record-api-url-missing-'))
  try {
    expect(
      resolveRecordApiUrl({
        [CONFIG_HOME_ENV]: join(root, 'config'),
      }),
    ).toBe(RECORD_API_ORIGIN)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the record API is configured only for a non-empty endpoint', () => {
  const root = mkdtempSync(join(tmpdir(), 'record-api-url-configured-'))
  try {
    const environment = { [CONFIG_HOME_ENV]: join(root, 'config') }
    setMachineValue('record.api_url', 'https://record.example.test', environment)
    expect(recordApiConfigured(environment)).toBe(true)
    setMachineValue('record.api_url', '  ', environment)
    expect(recordApiConfigured(environment)).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('address readers do not name the retired environment variables', () => {
  const root = resolve(import.meta.dir, '..')
  const readers = [
    'shared/record-api-url.ts',
    'hub/src/hosted-url.ts',
    'orchestrator/src/setup/setup-schedule-runtime.ts',
    'orchestrator/src/health/launch-agent-doctor.ts',
    'orchestrator/src/ask/worker-record-client.ts',
    'hub/web/scripts/page-probe.ts',
    'orchestrator/src/record/record-doctor.ts',
    'shared/launch-agent-skip.ts',
  ]
  for (const reader of readers) {
    const source = readFileSync(join(root, reader), 'utf8')
    expect(source, reader).not.toContain('BOTTEGA_RECORD_API_URL')
    expect(source, reader).not.toContain('BOTTEGA_HOSTED_URL')
  }
})
