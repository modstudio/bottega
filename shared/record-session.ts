import { randomUUID } from 'node:crypto'
import { readFileSync, rmSync } from 'node:fs'
import { PLATFORM_NAME, PLATFORM_SLUG } from './brand.ts'
import type { ConfigEnvironment } from './config-directory.ts'
import { forgetConfigReadMemo } from './config-read-memo.ts'
import { readOwnerOnlySecretFile } from './file-backed-secret-paths.ts'
import { decideKeyStore } from './key-store.ts'
import type { Keystore } from './key-store-constants.ts'
import {
  type AsyncSecurityRunner,
  deleteKeychainItem,
  keychainPlatform,
  probeKeychainStore,
  readKeychainItem,
  readKeychainItemAsync,
  type SecurityRunner,
  writeKeychainItem,
} from './keychain.ts'
import { refusal, renderRefusal } from './refusal.ts'
import { writeOwnerOnlySecretFile } from './secret-file-staging.ts'
import {
  recordSessionDirectory,
  recordSessionPath,
  recordSessionProbePath,
  recordSessionStampPath,
} from './state-directory.ts'

export type { AsyncSecurityRunner, SecurityRunner } from './keychain.ts'

const SERVICE = `${PLATFORM_NAME}-record-session`
const ACCOUNT = 'record'
const PROBE_ACCOUNT = 'record-probe'
const FILE_REMEDY = `run ${PLATFORM_SLUG} machine setup, or choose the file keystore directly with ${PLATFORM_SLUG} config set --machine machine.keystore file`
let memoizedToken: string | null | undefined
export const UNREADABLE_STAMP = Symbol('unreadable-record-session-stamp')
export type RecordSessionStamp = string | null | typeof UNREADABLE_STAMP
let memoizedStamp: RecordSessionStamp | undefined
let pendingToken: Promise<string | null> | null = null
let tokenGeneration = 0

function useFile(): boolean {
  return decideKeyStore(process.env) === 'file'
}

function readFileToken(): string | null {
  return readOwnerOnlySecretFile(recordSessionPath(process.env), 'record session')?.trim() || null
}

export function readRecordSessionStamp(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): RecordSessionStamp {
  try {
    return readFileSync(recordSessionStampPath(environment), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    return UNREADABLE_STAMP
  }
}

export function sameSessionStamp(
  left: RecordSessionStamp | undefined,
  right: RecordSessionStamp,
): boolean {
  if (left === undefined) return false
  if (right === UNREADABLE_STAMP) return true
  return left === right
}

function keychainFailureWithFileRemedy(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error)
  return new Error(`${message}; or ${FILE_REMEDY}`)
}

/** Explain why a legacy store token cannot be migrated by a read-only caller. */
export function legacyRecordSessionReadOnlyRefusal(): Error {
  return new Error(
    renderRefusal(
      refusal(
        'record.session-legacy-read-only',
        "the record session token is still in the store's legacy row and cannot be migrated through a read-only connection",
        {
          kind: 'edit',
          text: `from the main checkout, run ${PLATFORM_SLUG} record whoami once, so it migrates the record session token`,
        },
      ),
    ),
  )
}

function withKeychainRemedy<T>(operation: () => T): T {
  try {
    return operation()
  } catch (error) {
    if (keychainPlatform() !== 'linux') throw error
    throw keychainFailureWithFileRemedy(error)
  }
}

export function readRecordSessionToken(runner?: SecurityRunner): string | null {
  if (runner)
    return useFile()
      ? readFileToken()
      : withKeychainRemedy(() => readKeychainItem(SERVICE, ACCOUNT, runner))
  const stamp = readRecordSessionStamp()
  if (memoizedToken !== undefined && sameSessionStamp(memoizedStamp, stamp)) return memoizedToken
  const token = useFile()
    ? readFileToken()
    : withKeychainRemedy(() => readKeychainItem(SERVICE, ACCOUNT, runner))
  if (token !== null) {
    memoizedToken = token
    memoizedStamp = stamp
  }
  return token
}

export async function readRecordSessionTokenAsync(
  signal?: AbortSignal,
  runner?: AsyncSecurityRunner,
): Promise<string | null> {
  if (signal?.aborted) throw signal.reason
  const stamp = readRecordSessionStamp()
  if (memoizedToken !== undefined && sameSessionStamp(memoizedStamp, stamp)) return memoizedToken
  if (pendingToken) return raceCallerSignal(pendingToken, signal)
  if (useFile()) {
    const token = readFileToken()
    if (token !== null) {
      memoizedToken = token
      memoizedStamp = stamp
    }
    return token
  }
  const generation = tokenGeneration
  const read = readKeychainItemAsync(SERVICE, ACCOUNT, undefined, runner)
    .catch((error) => {
      if (keychainPlatform() !== 'linux') throw error
      throw keychainFailureWithFileRemedy(error)
    })
    .then((token) => {
      if (generation === tokenGeneration && token !== null) {
        memoizedToken = token
        memoizedStamp = stamp
      }
      return token
    })
    .finally(() => {
      if (pendingToken === read) pendingToken = null
    })
  pendingToken = read
  return raceCallerSignal(read, signal)
}

function raceCallerSignal<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return operation
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const aborted = () => reject(signal.reason)
    signal.addEventListener('abort', aborted, { once: true })
    operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted))
  })
}

type StoredRecordSessionSendOptions = {
  signal?: AbortSignal
  readToken?: () => string | null | Promise<string | null>
}

/** Send once with the stored token, refreshing and retrying once when another process changed it. */
export async function sendWithStoredRecordSessionToken<T extends { status: number }>(
  send: (token: string | null) => Promise<T>,
  options: StoredRecordSessionSendOptions = {},
): Promise<T> {
  const readToken =
    options.readToken ??
    (() =>
      options.signal ? readRecordSessionTokenAsync(options.signal) : readRecordSessionToken())
  const token = await readToken()
  const response = await send(token)
  if (response.status !== 401) return response
  forgetRecordSessionToken()
  const refreshedToken = await readToken()
  return refreshedToken !== token ? send(refreshedToken) : response
}

/** Forget the process copy so a later read observes a session changed by another process. */
export function forgetRecordSessionToken(): void {
  forgetConfigReadMemo()
  tokenGeneration += 1
  memoizedToken = undefined
  memoizedStamp = undefined
  pendingToken = null
}

/** Mark a record identity change so every process re-reads session-scoped identity. */
export function markRecordIdentityChanged(environment: ConfigEnvironment = process.env): void {
  writeOwnerOnlySecretFile(recordSessionStampPath(environment), randomUUID())
  forgetRecordSessionToken()
}

export function readRecordSessionFromStore(
  store: Keystore,
  environment: ConfigEnvironment,
  runner?: SecurityRunner,
): string | null {
  return store === 'file'
    ? readOwnerOnlySecretFile(recordSessionPath(environment), 'record session')?.trim() || null
    : readKeychainItem(SERVICE, ACCOUNT, runner, true)
}

export function writeRecordSessionToStore(
  token: string | null,
  store: Keystore,
  environment: ConfigEnvironment,
  runner?: SecurityRunner,
): void {
  if (store === 'keychain') {
    if (token === null) deleteKeychainItem(SERVICE, ACCOUNT, runner)
    else writeKeychainItem(SERVICE, ACCOUNT, token, runner)
    return
  }
  const path = recordSessionPath(environment)
  if (token === null) rmSync(path, { force: true })
  else {
    writeOwnerOnlySecretFile(path, token)
  }
}

export function writeRecordSessionToken(token: string, runner?: SecurityRunner): void {
  const store = decideKeyStore()
  const write = () => writeRecordSessionToStore(token, store, process.env, runner)
  if (store === 'keychain') withKeychainRemedy(write)
  else write()
  markRecordIdentityChanged()
}

/** Prove the selected record-session store is writable without touching the real session key. */
export function probeRecordSessionStore(runner?: SecurityRunner): void {
  const fileStore = useFile()
  try {
    if (fileStore) {
      const path = recordSessionProbePath(process.env)
      writeOwnerOnlySecretFile(path, randomUUID())
      rmSync(path, { force: true })
      return
    }
    probeKeychainStore(SERVICE, PROBE_ACCOUNT, runner)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const remedy = fileStore
      ? `make ${recordSessionDirectory(process.env)} a directory you own and can write`
      : FILE_REMEDY
    throw new Error(
      renderRefusal(
        refusal('record.session-store-unwritable', message, { kind: 'edit', text: remedy }),
      ),
    )
  }
}

export function clearRecordSessionToken(runner?: SecurityRunner): void {
  const store = decideKeyStore()
  const clear = () => writeRecordSessionToStore(null, store, process.env, runner)
  if (store === 'keychain') withKeychainRemedy(clear)
  else clear()
  markRecordIdentityChanged()
}
