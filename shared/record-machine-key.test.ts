import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_NAME } from './brand.ts'
import { recordMachineKeyFilePath } from './config-directory.ts'
import {
  clearRecordMachineKey,
  readRecordMachineKey,
  replaceRecordMachineKey,
  writeRecordMachineKey,
} from './record-machine-key.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test('the file store creates the record machine key with mode 0600', () => {
  const root = mkdtempSync(join(tmpdir(), 'record-machine-key-'))
  roots.push(root)
  const environment = {
    BOTTEGA_CONFIG_HOME: join(root, 'config'),
    BOTTEGA_KEYSTORE: 'file',
  }
  writeRecordMachineKey('fixture-key', environment)
  expect(statSync(recordMachineKeyFilePath(environment)).mode & 0o777).toBe(0o600)
  expect(readRecordMachineKey(environment)).toBe('fixture-key')
  replaceRecordMachineKey('replacement-key', environment)
  expect(readRecordMachineKey(environment)).toBe('replacement-key')
  clearRecordMachineKey(environment)
  expect(readRecordMachineKey(environment)).toBeNull()
})

test('the keychain store uses the branded service and machine account without argv secrets', () => {
  const secret = 'fixture-keychain-secret'
  const calls: Array<{ argv: string[]; stdin?: Uint8Array }> = []
  let stored = false
  const runner = (argv: string[], stdin?: Uint8Array) => {
    calls.push({ argv, stdin })
    if (argv[1] === '-i') stored = true
    const missing = argv.includes('find-generic-password') && !stored
    return {
      exitCode: missing ? 44 : 0,
      stdout: new TextEncoder().encode(
        argv.includes('find-generic-password') && stored ? `${secret}\n` : '',
      ),
      stderr: new Uint8Array(),
    }
  }
  const root = mkdtempSync(join(tmpdir(), 'record-machine-keychain-'))
  roots.push(root)
  const environment = { BOTTEGA_CONFIG_HOME: join(root, 'config'), BOTTEGA_KEYSTORE: 'keychain' }
  writeRecordMachineKey(secret, environment, runner)
  expect(readRecordMachineKey(environment, runner)).toBe(secret)
  expect(calls.flatMap((call) => call.argv)).not.toContain(secret)
  expect(calls.some((call) => new TextDecoder().decode(call.stdin).includes(secret))).toBeTrue()
  expect(calls.some((call) => call.argv.includes(`${PLATFORM_NAME}-record-machine-key`))).toBeTrue()
})
