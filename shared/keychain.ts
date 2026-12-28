import { randomUUID } from 'node:crypto'
import { startBounded, startBoundedSyncBytes } from './bounded-process.ts'
import { PLATFORM_NAME } from './brand.ts'

type SecurityResult = {
  exitCode: number
  stdout: Uint8Array
  stderr: Uint8Array
}

type RunnerEnvironment = Record<string, string | undefined>

export type SecurityRunner = (
  argv: string[],
  stdin?: Uint8Array,
  env?: RunnerEnvironment,
) => SecurityResult
export type AsyncSecurityRunner = (
  argv: string[],
  stdin?: Uint8Array,
  signal?: AbortSignal,
  env?: RunnerEnvironment,
) => Promise<SecurityResult>

export type SecretFailureKind =
  | 'libsecret-missing'
  | 'no-unlocked-collection'
  | 'no-session-bus'
  | 'other'

export class SecretStoreError extends Error {
  readonly kind: SecretFailureKind

  constructor(message: string, kind: SecretFailureKind) {
    super(message)
    this.name = 'SecretStoreError'
    this.kind = kind
  }
}

export type UsableKeychainProbeResult =
  | { usable: true }
  | { usable: false; kind: SecretFailureKind }

type KeychainBackend = 'security' | 'bun-secrets'
type LinuxSecretOperation = 'get' | 'set' | 'delete'

const MISSING_ITEM_EXIT_CODE = 44
const SECRET_FAILURE_EXIT_CODE = 70
const decoder = new TextDecoder()
const encoder = new TextEncoder()
const RUNNER_KEY = Symbol.for('orch.security-runner')
const PLATFORM_KEY = Symbol.for('orch.keychain-platform')
const SECRET_OPERATION_ENV = 'BOTTEGA_SECRET_OPERATION'
const SECRET_SERVICE_ENV = 'BOTTEGA_SECRET_SERVICE'
const SECRET_ACCOUNT_ENV = 'BOTTEGA_SECRET_ACCOUNT'
const MACHINE_PROBE_SERVICE = `${PLATFORM_NAME}-machine-keychain-probe`
const MACHINE_PROBE_ACCOUNT = 'machine-setup'
const COLLECTION_LOCKED_ARGV = [
  'busctl',
  '--user',
  'get-property',
  'org.freedesktop.secrets',
  '/org/freedesktop/secrets/aliases/default',
  'org.freedesktop.Secret.Collection',
  'Locked',
]
const UNLOCK_LOGIN_KEYRING_REMEDY =
  'gnome-keyring-daemon --replace --unlock --components=secrets --daemonize, providing the password on stdin'

const LINUX_SECRET_SCRIPT = String.raw`
const operation = process.env.${SECRET_OPERATION_ENV};
const service = process.env.${SECRET_SERVICE_ENV};
const name = process.env.${SECRET_ACCOUNT_ENV};
try {
  if (operation === "get") {
    const value = await Bun.secrets.get({ service, name });
    if (value === null) process.exit(${MISSING_ITEM_EXIT_CODE});
    await Bun.write(Bun.stdout, value);
  } else if (operation === "set") {
    const value = await Bun.stdin.text();
    await Bun.secrets.set({ service, name, value });
  } else if (operation === "delete") {
    if (!(await Bun.secrets.delete({ service, name }))) process.exit(${MISSING_ITEM_EXIT_CODE});
  } else {
    throw new Error("unknown secret operation");
  }
} catch (error) {
  const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
  const message = error instanceof Error ? error.message : String(error);
  console.error(JSON.stringify({ code, message }));
  process.exit(${SECRET_FAILURE_EXIT_CODE});
}
`.trim()

function injectedRunner(): SecurityRunner | undefined {
  const holder = globalThis as typeof globalThis & { [RUNNER_KEY]?: SecurityRunner }
  return holder[RUNNER_KEY]
}

function runSecurity(argv: string[], stdin?: Uint8Array, env?: RunnerEnvironment): SecurityResult {
  const injected = injectedRunner()
  if (injected) return env ? injected(argv, stdin, env) : injected(argv, stdin)
  if (process.env.NODE_ENV === 'test')
    throw new Error('keychain access requires an injected security runner in tests')
  const result = startBoundedSyncBytes(argv, {
    budget: 'keychain',
    ...(stdin ? { stdin } : {}),
    ...(env ? { env } : {}),
  })
  return { exitCode: result.exitCode, stdout: result.stdout, stderr: encoder.encode(result.stderr) }
}

async function runSecurityAsync(
  argv: string[],
  stdin?: Uint8Array,
  signal?: AbortSignal,
  env?: RunnerEnvironment,
): Promise<SecurityResult> {
  const injected = injectedRunner()
  if (injected) return env ? injected(argv, stdin, env) : injected(argv, stdin)
  if (process.env.NODE_ENV === 'test')
    throw new Error('keychain access requires an injected security runner in tests')
  const result = await startBounded(argv, {
    budget: 'keychain',
    ...(stdin ? { stdin } : {}),
    ...(env ? { env } : {}),
    signal,
  })
  return {
    exitCode: result.exitCode,
    stdout: encoder.encode(result.stdout),
    stderr: encoder.encode(result.stderr),
  }
}

function failure(operation: string, result: SecurityResult, redactedValue?: string): Error {
  let detail = decoder.decode(result.stderr).trim()
  if (redactedValue) detail = detail.replaceAll(redactedValue, '***')
  return new Error(
    `security ${operation} failed with exit code ${result.exitCode}${detail ? `: ${detail}` : ''}`,
  )
}

export function classifySecretFailure(code: string, message: string): SecretFailureKind {
  if (code === 'ERR_SECRETS_PLATFORM_ERROR' && message.includes('libsecret not available'))
    return 'libsecret-missing'
  if (message.includes('/org/freedesktop/secrets/collection/login')) return 'no-unlocked-collection'
  if (
    /cannot autolaunch d-bus|dbus_session_bus_address|failed to connect to socket|(?:d-bus|dbus).*(?:connect|session bus)/i.test(
      message,
    )
  )
    return 'no-session-bus'
  return 'other'
}

export function parseCollectionLocked(result: SecurityResult): boolean | null {
  if (result.exitCode !== 0) return null
  const output = decoder.decode(result.stdout).trim()
  if (output === 'b true') return true
  if (output === 'b false') return false
  return null
}

export function decideNullRead(locked: boolean | null): 'locked' | 'missing' | 'missing-unchecked' {
  if (locked === true) return 'locked'
  if (locked === false) return 'missing'
  return 'missing-unchecked'
}

export function decideKeychainBackend(platform: string): KeychainBackend {
  if (platform === 'darwin') return 'security'
  if (platform === 'linux') return 'bun-secrets'
  throw new Error(`keychain storage is unsupported on platform ${platform}`)
}

export function keychainPlatform(): string {
  const holder = globalThis as typeof globalThis & { [PLATFORM_KEY]?: string }
  return holder[PLATFORM_KEY] ?? process.platform
}

function linuxEnvironment(
  operation: LinuxSecretOperation,
  service: string,
  account: string,
): RunnerEnvironment {
  return {
    ...process.env,
    BUN_BE_BUN: '1',
    [SECRET_OPERATION_ENV]: operation,
    [SECRET_SERVICE_ENV]: service,
    [SECRET_ACCOUNT_ENV]: account,
  }
}

function linuxArgv(): string[] {
  return [process.execPath, '-e', LINUX_SECRET_SCRIPT]
}

function parseSecretFailure(result: SecurityResult): { code: string; message: string } {
  const detail = decoder.decode(result.stderr).trim()
  try {
    const parsed = JSON.parse(detail) as { code?: unknown; message?: unknown }
    return {
      code: typeof parsed.code === 'string' ? parsed.code : '',
      message: typeof parsed.message === 'string' ? parsed.message : detail,
    }
  } catch {
    return { code: '', message: detail }
  }
}

function noUnlockedCollectionFailure(operation: LinuxSecretOperation): SecretStoreError {
  return new SecretStoreError(
    `Bun.secrets ${operation} refused: no unlocked login keyring is available; start and unlock it with ${UNLOCK_LOGIN_KEYRING_REMEDY}`,
    'no-unlocked-collection',
  )
}

function secretFailure(
  operation: LinuxSecretOperation,
  result: SecurityResult,
  redactedValue?: string,
): Error {
  const parsed = parseSecretFailure(result)
  const code = parsed.code
  const message = redactedValue ? parsed.message.replaceAll(redactedValue, '***') : parsed.message
  const kind = classifySecretFailure(code, message)
  if (kind === 'libsecret-missing') {
    return new SecretStoreError(
      `Bun.secrets ${operation} refused: libsecret and a Secret Service keyring are unavailable; install libsecret-1-0 and gnome-keyring`,
      kind,
    )
  }
  if (kind === 'no-unlocked-collection') {
    return noUnlockedCollectionFailure(operation)
  }
  if (kind === 'no-session-bus') {
    return new SecretStoreError(
      `Bun.secrets ${operation} refused: no user D-Bus session is reachable; run inside a user D-Bus session`,
      kind,
    )
  }
  return new SecretStoreError(
    `Bun.secrets ${operation} failed with exit code ${result.exitCode}${message ? `: ${message}` : ''}`,
    kind,
  )
}

type CollectionLockCheck = { locked: boolean | null; reason: string }

function collectionLockCheckResult(result: SecurityResult): CollectionLockCheck {
  const reason = decoder.decode(result.stderr).trim().split(/\r?\n/, 1)[0] ?? ''
  return { locked: parseCollectionLocked(result), reason }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function checkCollectionLocked(runner: SecurityRunner): CollectionLockCheck {
  try {
    return collectionLockCheckResult(runner(COLLECTION_LOCKED_ARGV))
  } catch (error) {
    return { locked: null, reason: errorMessage(error) }
  }
}

async function checkCollectionLockedAsync(
  runner: AsyncSecurityRunner,
  signal?: AbortSignal,
): Promise<CollectionLockCheck> {
  try {
    return collectionLockCheckResult(await runner(COLLECTION_LOCKED_ARGV, undefined, signal))
  } catch (error) {
    if (signal?.aborted) throw signal.reason
    return { locked: null, reason: errorMessage(error) }
  }
}

function uncheckedLockReason(reason: string): string {
  return reason || 'busctl returned no readable lock state'
}

function resolveNullRead(check: CollectionLockCheck, strict = false): null {
  const decision = decideNullRead(check.locked)
  if (decision === 'locked') throw noUnlockedCollectionFailure('get')
  if (decision === 'missing-unchecked') {
    if (strict) throw new SecretStoreError('keyring lock state could not be checked', 'other')
    console.error(
      `keyring lock state could not be checked (${uncheckedLockReason(check.reason)}); if the login keyring is locked, unlock it with ${UNLOCK_LOGIN_KEYRING_REMEDY}`,
    )
  }
  return null
}

function linuxResult(
  operation: LinuxSecretOperation,
  result: SecurityResult,
  redactedValue?: string,
): string | null {
  if (result.exitCode === MISSING_ITEM_EXIT_CODE) return null
  if (result.exitCode !== 0) throw secretFailure(operation, result, redactedValue)
  return decoder.decode(result.stdout).trim() || null
}

export function readLinuxKeychainItem(
  service: string,
  account: string,
  runner: SecurityRunner = runSecurity,
  strict = false,
): string | null {
  const result = runner(linuxArgv(), undefined, linuxEnvironment('get', service, account))
  const value = linuxResult('get', result)
  if (strict && result.exitCode === 0 && value === null)
    throw new SecretStoreError('keyring returned an empty item', 'other')
  return value ?? resolveNullRead(checkCollectionLocked(runner), strict)
}

async function readLinuxKeychainItemAsync(
  service: string,
  account: string,
  signal?: AbortSignal,
  runner: AsyncSecurityRunner = runSecurityAsync,
): Promise<string | null> {
  const injected = injectedRunner()
  if (injected) return readLinuxKeychainItem(service, account, injected)
  if (runner !== runSecurityAsync) {
    const value = linuxResult(
      'get',
      await runner(linuxArgv(), undefined, signal, linuxEnvironment('get', service, account)),
    )
    return value ?? resolveNullRead(await checkCollectionLockedAsync(runner, signal))
  }
  if (process.env.NODE_ENV === 'test')
    throw new Error('keychain access requires an injected security runner in tests')
  if (signal?.aborted) throw signal.reason
  let abort: (() => void) | undefined
  const aborted = new Promise<never>((_, reject) => {
    abort = () => reject(signal?.reason)
    signal?.addEventListener('abort', abort, { once: true })
  })
  let value: string | null
  try {
    value = await Promise.race([Bun.secrets.get({ service, name: account }), aborted])
  } catch (error) {
    if (signal?.aborted) throw signal.reason
    const candidate = error as { code?: unknown; message?: unknown }
    const code = typeof candidate.code === 'string' ? candidate.code : ''
    const message = typeof candidate.message === 'string' ? candidate.message : String(error)
    throw secretFailure('get', {
      exitCode: SECRET_FAILURE_EXIT_CODE,
      stdout: new Uint8Array(),
      stderr: encoder.encode(JSON.stringify({ code, message })),
    })
  } finally {
    if (abort) signal?.removeEventListener('abort', abort)
  }
  return value ?? resolveNullRead(await checkCollectionLockedAsync(runSecurityAsync, signal))
}

export function writeLinuxKeychainItem(
  service: string,
  account: string,
  value: string,
  runner: SecurityRunner = runSecurity,
): void {
  const result = runner(
    linuxArgv(),
    encoder.encode(value),
    linuxEnvironment('set', service, account),
  )
  linuxResult('set', result, value)
  if (readLinuxKeychainItem(service, account, runner) !== value)
    throw new Error('Bun.secrets set verification failed: stored value did not match')
}

export function deleteLinuxKeychainItem(
  service: string,
  account: string,
  runner: SecurityRunner = runSecurity,
): void {
  linuxResult(
    'delete',
    runner(linuxArgv(), undefined, linuxEnvironment('delete', service, account)),
  )
}

export function readKeychainItem(
  service: string,
  account: string,
  runner: SecurityRunner = runSecurity,
  strict = false,
): string | null {
  if (decideKeychainBackend(keychainPlatform()) === 'bun-secrets')
    return readLinuxKeychainItem(service, account, runner, strict)
  const result = runner(['security', 'find-generic-password', '-a', account, '-s', service, '-w'])
  if (result.exitCode === MISSING_ITEM_EXIT_CODE) return null
  if (result.exitCode !== 0) throw failure('find-generic-password', result)
  if (strict && !decoder.decode(result.stdout).trim())
    throw new Error('keychain returned an empty item')
  return decoder.decode(result.stdout).trim() || null
}

export async function readKeychainItemAsync(
  service: string,
  account: string,
  signal?: AbortSignal,
  runner: AsyncSecurityRunner = runSecurityAsync,
): Promise<string | null> {
  if (decideKeychainBackend(keychainPlatform()) === 'bun-secrets')
    return readLinuxKeychainItemAsync(service, account, signal, runner)
  const result = await runner(
    ['security', 'find-generic-password', '-a', account, '-s', service, '-w'],
    undefined,
    signal,
  )
  if (result.exitCode === MISSING_ITEM_EXIT_CODE) return null
  if (result.exitCode !== 0) throw failure('find-generic-password', result)
  return decoder.decode(result.stdout).trim() || null
}

export function writeKeychainItem(
  service: string,
  account: string,
  value: string,
  runner: SecurityRunner = runSecurity,
  exclusive = false,
): void {
  if (decideKeychainBackend(keychainPlatform()) === 'bun-secrets') {
    writeLinuxKeychainItem(service, account, value, runner)
    return
  }
  const command = `add-generic-password ${exclusive ? '' : '-U '}-a ${quoteSecurityInputToken(account)} -s ${quoteSecurityInputToken(service)} -w ${quoteSecurityInputToken(value)}\n`
  const result = runner(['security', '-i'], encoder.encode(command))
  if (result.exitCode !== 0) throw failure('add-generic-password', result, value)
  if (readKeychainItem(service, account, runner) !== value)
    throw new Error('security add-generic-password verification failed: stored value did not match')
}

export function quoteSecurityInputToken(value: string): string {
  if (/[\r\n]/.test(value))
    throw new Error(
      'macOS keychain values written through security cannot contain line breaks; store the value without line breaks',
    )
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

export function deleteKeychainItem(
  service: string,
  account: string,
  runner: SecurityRunner = runSecurity,
): void {
  if (decideKeychainBackend(keychainPlatform()) === 'bun-secrets') {
    deleteLinuxKeychainItem(service, account, runner)
    return
  }
  const result = runner(['security', 'delete-generic-password', '-a', account, '-s', service])
  if (result.exitCode === MISSING_ITEM_EXIT_CODE) return
  if (result.exitCode !== 0) throw failure('delete-generic-password', result)
}

/** Prove a keychain is usable by writing and removing a disposable item. */
export function probeKeychainStore(
  service: string,
  account: string,
  runner?: SecurityRunner,
): void {
  let writeError: unknown
  try {
    writeKeychainItem(service, account, randomUUID(), runner)
  } catch (error) {
    writeError = error
  }
  try {
    deleteKeychainItem(service, account, runner)
  } catch (error) {
    if (!writeError) throw error
  }
  if (writeError) throw writeError
}

/** Classify whether the machine can read its platform keychain without changing it. */
export function probeMachineKeychain(runner?: SecurityRunner): UsableKeychainProbeResult {
  try {
    readKeychainItem(MACHINE_PROBE_SERVICE, MACHINE_PROBE_ACCOUNT, runner, true)
    return { usable: true }
  } catch (error) {
    return {
      usable: false,
      kind: error instanceof SecretStoreError ? error.kind : 'other',
    }
  }
}
