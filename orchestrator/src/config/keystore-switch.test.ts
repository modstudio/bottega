import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspect } from 'node:util'
import { PLATFORM_NAME } from '../../../shared/brand.ts'
import {
  configSecretStagingDirectory,
  machineKeyFilePath,
  machineSigningKeyFilePath,
  recordMachineKeyFilePath,
} from '../../../shared/config-directory.ts'
import { credentialMachineTrustCommands } from '../../../shared/credential-machine-trust.ts'
import type { Keystore } from '../../../shared/key-store-constants.ts'
import type { SecurityRunner } from '../../../shared/keychain.ts'
import {
  readMachineFileValue,
  readMachineValue,
  setMachineValue,
} from '../../../shared/machine-config.ts'
import { readMachineKey, writeMachineKey } from '../../../shared/machine-key-store.ts'
import {
  generateMachineSigningKeyPair,
  readMachineSigningKey,
  writeMachineSigningKey,
} from '../../../shared/machine-signing-key.ts'
import {
  readRecordMachineKey,
  writeRecordMachineKeyToStore,
} from '../../../shared/record-machine-key.ts'
import {
  markRecordIdentityChanged,
  readRecordSessionFromStore,
  readRecordSessionStamp,
  writeRecordSessionToStore,
} from '../../../shared/record-session.ts'
import { generateMachineKeyPair } from '../../../shared/secret-envelope.ts'
import {
  recordSessionDirectory,
  recordSessionPath,
  recordSessionStampPath,
} from '../../../shared/state-directory.ts'
import { setupEnvironmentService } from '../setup/setup-environment-runtime.ts'
import { gatherKeystoreSetupFact } from '../setup/setup-facts.ts'
import { switchKeystore } from './keystore-switch.ts'
import { deleteConfigEntry, setConfigEntry } from './machine-settings.ts'

const runnerKey = Symbol.for('orch.security-runner')
const platformKey = Symbol.for('orch.keychain-platform')
const globals = globalThis as typeof globalThis & {
  [runnerKey]?: SecurityRunner
  [platformKey]?: string
}
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const result = (exitCode: number, stdout = '', stderr = '') => ({
  exitCode,
  stdout: encoder.encode(stdout),
  stderr: encoder.encode(stderr),
})
const sessionName = `${PLATFORM_NAME}-record-session/record`
const recordMachineName = `${PLATFORM_NAME}-record-machine-key/machine`
const session = 'fixture-session-credential'
const recordKey = 'fixture-machine-credential'
let root: string
let env: { BOTTEGA_CONFIG_HOME: string; BOTTEGA_STATE_HOME: string }
let stored: Map<string, string>
let savedRunner: SecurityRunner | undefined
let savedPlatform: string | undefined

const runner: SecurityRunner = (argv, stdin) => {
  if (stdin) {
    const fields = [...decoder.decode(stdin).matchAll(/"([^"]*)"/g)].map((match) => match[1])
    stored.set(`${fields[1]}/${fields[0]}`, fields[2]!)
    return result(0)
  }
  const name = `${argv[argv.indexOf('-s') + 1]}/${argv[argv.indexOf('-a') + 1]}`
  if (argv[1] === 'delete-generic-password') return result(stored.delete(name) ? 0 : 44)
  const value = stored.get(name)
  return value === undefined ? result(44) : result(0, value)
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'keystore-switch-'))
  env = { BOTTEGA_CONFIG_HOME: join(root, 'config'), BOTTEGA_STATE_HOME: join(root, 'state') }
  stored = new Map()
  savedRunner = globals[runnerKey]
  savedPlatform = globals[platformKey]
  globals[runnerKey] = runner
  globals[platformKey] = 'darwin'
})

afterEach(() => {
  if (savedRunner) globals[runnerKey] = savedRunner
  else delete globals[runnerKey]
  if (savedPlatform) globals[platformKey] = savedPlatform
  else delete globals[platformKey]
  rmSync(root, { recursive: true, force: true })
})

const select = (store: Keystore) => setMachineValue('machine.keystore', store, env)
const move = (store: Keystore) => switchKeystore({ kind: 'set', value: store }, env)
function refusedSwitch(store: Keystore): Error {
  try {
    move(store)
  } catch (error) {
    if (error instanceof Error) return error
    throw error
  }
  throw new Error('expected the keystore switch to refuse')
}

function expectNoSecrets(error: Error): void {
  const diagnostic = inspect(error, { depth: null })
  expect(diagnostic).not.toContain(session)
  expect(diagnostic).not.toContain(recordKey)
}

const tokens = (store: Keystore) => [
  readRecordSessionFromStore(store, env),
  readRecordMachineKey(env, undefined, store),
]
const writeTokens = (store: Keystore, token = session, key = recordKey) => {
  writeRecordSessionToStore(token, store, env)
  writeRecordMachineKeyToStore(key, store, env)
}

for (const source of ['keychain', 'file'] as const) {
  const destination = source === 'file' ? 'keychain' : 'file'

  test(`copies and reads back all credentials from ${source} to ${destination}`, async () => {
    select(source)
    const machine = await generateMachineKeyPair()
    const signing = generateMachineSigningKeyPair()
    writeMachineKey(machine, env)
    writeMachineSigningKey(signing, env)
    writeTokens(source)
    const outcome = move(destination)
    const effective = { ...env, BOTTEGA_KEYSTORE: outcome.value }
    expect(readMachineValue('machine.keystore', env)).toBe(destination)
    expect(readMachineKey(env)?.privateKey).toEqual(machine.privateKey)
    expect(readMachineSigningKey(env)?.privateKey).toEqual(signing.privateKey)
    expect(readRecordMachineKey(env)).toBe(recordKey)
    expect(readRecordSessionFromStore(effective.BOTTEGA_KEYSTORE, env)).toBe(session)
    expect(tokens(source)).toEqual([session, recordKey])
    expect(outcome.message.match(/copied/g)).toHaveLength(4)
    expect(outcome.message).not.toContain(session)
    expect(outcome.message).not.toContain(recordKey)
    for (const path of [
      machineKeyFilePath(env),
      machineSigningKeyFilePath(env),
      recordMachineKeyFilePath(env),
      recordSessionPath(env),
    ])
      expect(statSync(path).mode & 0o777).toBe(0o600)
    for (const path of [env.BOTTEGA_CONFIG_HOME, recordSessionDirectory(env)])
      expect(statSync(path).mode & 0o777).toBe(0o700)
    expect(typeof readRecordSessionStamp(env)).toBe('string')
  })

  test(`recovers a populated ${destination} store when ${source} is empty`, async () => {
    select(source)
    const machine = await generateMachineKeyPair()
    writeMachineKey(machine, env, undefined, destination)
    writeTokens(destination)
    expect(move(destination).message).toContain('No items copied')
    expect(readMachineKey(env)?.privateKey).toEqual(machine.privateKey)
    expect(tokens(destination)).toEqual([session, recordKey])
  })

  test(`removes stale tokens in ${destination} when absent from a nonempty ${source}`, async () => {
    select(source)
    writeMachineKey(await generateMachineKeyPair(), env)
    writeTokens(destination)
    expect(move(destination).message.match(/removed/g)).toHaveLength(2)
    expect(tokens(destination)).toEqual([null, null])
  })

  test(`refuses a destination identity missing from ${source} or distinct from its identity`, async () => {
    select(source)
    const machine = await generateMachineKeyPair()
    writeMachineKey(machine, env, undefined, destination)
    writeTokens(source)
    expect(() => move(destination)).toThrow('different machine key')
    writeMachineKey(await generateMachineKeyPair(), env)
    expect(() => move(destination)).toThrow('different machine key')
    expect(readMachineValue('machine.keystore', env)).toBe(source)
    expect(tokens(destination)).toEqual([null, null])
    expect(readMachineKey(env, undefined, destination)?.privateKey).toEqual(machine.privateKey)
  })

  test(`restores destination values and selection when the session stamp fails after switching from ${source}`, async () => {
    select(source)
    writeMachineKey(await generateMachineKeyPair(), env)
    writeTokens(source)
    writeRecordSessionToStore('old-session', destination, env)
    mkdirSync(recordSessionStampPath(env))
    const error = refusedSwitch(destination)
    expect(error.message).toContain('refusal: keystore-switch.stamp-refresh-failed')
    expect(error.message).toContain((error.cause as Error).message)
    expectNoSecrets(error)
    expect(readMachineValue('machine.keystore', env)).toBe(source)
    expect(tokens(source)).toEqual([session, recordKey])
    expect(tokens(destination)).toEqual(['old-session', null])
    expect(readMachineKey(env, undefined, destination)).toBeNull()
  })
}

test('switches to files under a symlinked config root', async () => {
  const actualConfig = join(root, 'actual-config')
  mkdirSync(actualConfig, { mode: 0o700 })
  symlinkSync(actualConfig, env.BOTTEGA_CONFIG_HOME)
  const machine = await generateMachineKeyPair()
  const signing = generateMachineSigningKeyPair()
  writeMachineKey(machine, env)
  writeMachineSigningKey(signing, env)
  writeTokens('keychain')

  expect(move('file').value).toBe('file')
  expect(readMachineValue('machine.keystore', env)).toBe('file')
  expect(readMachineKey(env)?.privateKey).toEqual(machine.privateKey)
  expect(readMachineSigningKey(env)?.privateKey).toEqual(signing.privateKey)
  expect(tokens('file')).toEqual([session, recordKey])
  for (const path of ['machine-key', 'machine-signing-key', 'record-machine-key'])
    expect(statSync(join(actualConfig, path)).mode & 0o777).toBe(0o600)
})

test('keeps the specific remedy for a source file with wide permissions', async () => {
  select('file')
  writeMachineKey(await generateMachineKeyPair(), env)
  const path = machineKeyFilePath(env)
  chmodSync(path, 0o644)

  const error = refusedSwitch('keychain')
  expect(error.message).toContain('refusal: secret-file.permissions-too-wide')
  expect(error.message).toContain(`chmod 600 ${path}`)
  expect(error.message).not.toContain('restore access to the owner-only files')
  expect(readMachineValue('machine.keystore', env)).toBe('file')
})

test('reports the staging cause and refuses a staging directory symlink', () => {
  const staging = configSecretStagingDirectory(env)
  mkdirSync(env.BOTTEGA_CONFIG_HOME)
  symlinkSync(root, staging)

  const error = refusedSwitch('file')
  expect(error.message).toContain('refusal: keystore-switch.staging-failed')
  expect(error.cause).toBeInstanceOf(Error)
  expect(error.message).toContain(`config secret staging path is not a directory: ${staging}`)
})

test('reports keychain read diagnostics with stdout and stderr excluded from the cause', () => {
  globals[runnerKey] = () => result(70, recordKey, `failure detail ${session}`)
  const error = refusedSwitch('file')

  expect(error.message).toContain('refusal: keystore-switch.unreadable-store')
  expect(error.message).toContain('security find-generic-password failed with exit code 70 (other)')
  expect(error.cause).toBeInstanceOf(Error)
  expectNoSecrets(error)
})

test('keeps the remedy for a classified Linux keychain failure', () => {
  globals[platformKey] = 'linux'
  globals[runnerKey] = () => result(70, '', `Cannot autolaunch D-Bus without X11: ${session}`)
  const error = refusedSwitch('file')

  expect(error.message).toContain('refusal: keystore-switch.unreadable-store')
  expect(error.message).toContain('no-session-bus')
  expect(error.message).toContain('cleared by: run inside a user D-Bus session')
  expectNoSecrets(error)
})

test('sanitizes a keychain read failure during write verification', () => {
  select('file')
  writeTokens('file')
  let failNextRead = false
  globals[runnerKey] = (argv, stdin) => {
    if (failNextRead) {
      failNextRead = false
      return result(70, '', session)
    }
    if (stdin) failNextRead = true
    return runner(argv, stdin)
  }

  const error = refusedSwitch('keychain')
  expect(error.message).toContain('refusal: keystore-switch.write-failed')
  expect(error.message).toContain('security find-generic-password failed with exit code 70 (other)')
  expectNoSecrets(error)
  expect(readMachineValue('machine.keystore', env)).toBe('file')
  expect(tokens('keychain')).toEqual([null, null])
})

test('reports every incomplete rollback item and the selection without raw keychain stderr', () => {
  select('file')
  writeTokens('file')
  mkdirSync(recordSessionStampPath(env))
  globals[runnerKey] = (argv, stdin) =>
    argv[1] === 'delete-generic-password'
      ? result(70, '', `${session} ${recordKey}`)
      : runner(argv, stdin)

  const error = refusedSwitch('keychain')
  expect(error.message).toContain('refusal: keystore-switch.rollback-incomplete')
  expect(error.message).toContain('file keystore is selected now')
  expect(error.message).toContain('could not restore record session token')
  expect(error.message).toContain('could not restore record machine key')
  expect(error.message).toContain(
    'security delete-generic-password failed with exit code 70 (other)',
  )
  expect(error.cause).toBeInstanceOf(Error)
  expectNoSecrets(error)
  expect(readMachineValue('machine.keystore', env)).toBe('file')
})

test('refuses a locked macOS keychain through config set, config delete and setup', async () => {
  globals[runnerKey] = () => result(70, '', session)
  const remedy = 'run security unlock-keychain in this same session'
  await expect(
    setConfigEntry('machine.keystore', 'file', 'machine', undefined, undefined, env),
  ).rejects.toThrow(remedy)
  expect(() => gatherKeystoreSetupFact(env)).toThrow(remedy)
  expect(() => setupEnvironmentService.setKeystore('file', env)).toThrow(remedy)

  select('file')
  await expect(
    deleteConfigEntry('machine.keystore', 'machine', undefined, undefined, env),
  ).rejects.toThrow(remedy)
  expect(readMachineValue('machine.keystore', env)).toBe('file')
  expect(tokens('file')).toEqual([null, null])
})

test('refuses an empty keychain read instead of leaving that credential behind', () => {
  writeTokens('keychain')
  globals[runnerKey] = (argv, stdin) =>
    argv.includes(`${PLATFORM_NAME}-machine-key`) ? result(0) : runner(argv, stdin)
  expect(() => move('file')).toThrow('cannot read machine key from the keychain keystore')
  expect(readMachineValue('machine.keystore', env)).toBe('keychain')
  expect(tokens('file')).toEqual([null, null])
})

for (const explicit of [true, false]) {
  test(`deletes the keystore setting with the keychain selected ${explicit ? 'explicitly' : 'by default'}`, async () => {
    if (explicit) select('keychain')
    globals[runnerKey] = () => {
      throw new Error('deleting the setting must not access the keychain')
    }
    const result = await deleteConfigEntry('machine.keystore', 'machine', undefined, undefined, env)
    expect(result.message).toBe(
      explicit
        ? 'Keystore setting removed. The keychain stays selected.'
        : 'keychain keystore already in use',
    )
    expect(readMachineFileValue('machine.keystore', env)).toBeUndefined()
    expect(readMachineValue('machine.keystore', env)).toBe('keychain')
  })
}

test('sets up a fresh Linux machine with no session bus and refuses fallback after a prior session', () => {
  globals[platformKey] = 'linux'
  globals[runnerKey] = () => result(70, '', 'Cannot autolaunch D-Bus without X11 $DISPLAY')
  expect(gatherKeystoreSetupFact(env).keychainUsable).toBe(false)
  markRecordIdentityChanged(env)
  expect(() => gatherKeystoreSetupFact(env)).toThrow('cannot read the keychain keystore')
  rmSync(recordSessionStampPath(env))
  const message = setupEnvironmentService.setKeystore('file', env)
  expect(message).toContain('may need a new machine key')
  expect(message).toContain(credentialMachineTrustCommands({ space: '<slug>' }).init)
  expect(gatherKeystoreSetupFact(env).value).toBe('file')
})

test('refuses unverified Linux null reads and a keystore environment override', () => {
  globals[platformKey] = 'linux'
  globals[runnerKey] = (argv) => (argv[0] === 'busctl' ? result(1) : result(44))
  expect(() => gatherKeystoreSetupFact(env)).toThrow('cannot read the keychain keystore')
  expect(() =>
    switchKeystore({ kind: 'set', value: 'file' }, { ...env, BOTTEGA_KEYSTORE: 'file' }),
  ).toThrow('unset BOTTEGA_KEYSTORE')
  expect(move('keychain').message).toBe('keychain keystore already in use')
})

test('uses the latest source tokens if they change or disappear during the switch', () => {
  writeTokens('keychain')
  globals[runnerKey] = (argv, stdin, environment) => {
    if (readMachineValue('machine.keystore', env) === 'file') {
      stored.delete(sessionName)
      stored.set(recordMachineName, 'replacement-record-key')
    }
    return runner(argv, stdin, environment)
  }
  expect(move('file').message).toContain('record session token: removed')
  expect(tokens('file')).toEqual([null, 'replacement-record-key'])
})

for (const phase of ['write', 'read-back'] as const) {
  test(`rolls back when a destination token fails ${phase}`, async () => {
    select('file')
    writeMachineKey(await generateMachineKeyPair(), env)
    writeTokens('file')
    writeTokens('keychain', 'older-session', 'older-record-key')
    let targetWritten = false
    let readsAfterWrite = 0
    globals[runnerKey] = (argv, stdin) => {
      if (stdin && decoder.decode(stdin).includes(recordKey)) {
        if (phase === 'write') return result(70, '', recordKey)
        targetWritten = true
      }
      if (
        targetWritten &&
        argv[1] === 'find-generic-password' &&
        argv.includes(`${PLATFORM_NAME}-record-machine-key`) &&
        ++readsAfterWrite === 2
      )
        return result(0, 'mismatched-read')
      return runner(argv, stdin)
    }
    const error = refusedSwitch('keychain')
    expect(error.message).toContain(
      phase === 'write'
        ? 'refusal: keystore-switch.write-failed'
        : 'refusal: keystore-switch.verification-failed',
    )
    if (phase === 'write') {
      expect((error.cause as Error).message).toContain('exit code 70: ***')
      expect(error.message).toContain('exit code 70: ***')
    }
    expectNoSecrets(error)
    expect(readMachineValue('machine.keystore', env)).toBe('file')
    expect(readMachineKey(env, undefined, 'keychain')).toBeNull()
    expect(tokens('file')).toEqual([session, recordKey])
    expect(tokens('keychain')).toEqual(['older-session', 'older-record-key'])
  })
}

test('rolls back a completed copy if the machine setting cannot be written', () => {
  writeTokens('keychain')
  writeTokens('file', 'older-session', 'older-record-key')
  const path = join(env.BOTTEGA_CONFIG_HOME, 'machine.toml')
  globals[runnerKey] = (argv, stdin) => {
    if (!stdin) mkdirSync(path, { recursive: true })
    return runner(argv, stdin)
  }
  const error = refusedSwitch('file')
  expect(error.message).toContain('refusal: machine-config.unreadable')
  expect(error.message).toContain(`make ${path} a readable file`)
  expectNoSecrets(error)
  rmSync(path, { recursive: true })
  globals[runnerKey] = runner
  expect(readMachineValue('machine.keystore', env)).toBe('keychain')
  expect(tokens('keychain')).toEqual([session, recordKey])
  expect(tokens('file')).toEqual(['older-session', 'older-record-key'])
})

test('removes a token that disappears from the file source during copy to keychain', () => {
  select('file')
  writeTokens('file')
  globals[runnerKey] = (argv, stdin) => {
    if (stdin && decoder.decode(stdin).includes(recordKey))
      writeRecordSessionToStore(null, 'file', env)
    return runner(argv, stdin)
  }
  expect(move('keychain').message).toContain('record session token: removed')
  expect(tokens('keychain')).toEqual([null, recordKey])
})

test('reclaims only abandoned staging files and leaves no temporary credentials after copying', () => {
  const stagedName = (pid: number) => `.secret-${pid}-00000000-0000-0000-0000-000000000000`
  const abandoned = stagedName(2147483647)
  const live = stagedName(process.pid)
  const directories = [configSecretStagingDirectory(env), recordSessionDirectory(env)]
  for (const directory of directories) {
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, abandoned), 'abandoned fixture', { mode: 0o600 })
    writeFileSync(join(directory, live), 'active fixture', { mode: 0o600 })
    writeFileSync(join(directory, 'unrelated'), '', { mode: 0o600 })
  }
  writeTokens('keychain')
  move('file')
  for (const directory of directories) {
    expect(readdirSync(directory).sort()).toEqual(
      directory === recordSessionDirectory(env)
        ? [live, 'session', 'session.stamp', 'unrelated'].sort()
        : [live, 'unrelated'].sort(),
    )
    expect(statSync(directory).mode & 0o777).toBe(0o700)
  }
})
