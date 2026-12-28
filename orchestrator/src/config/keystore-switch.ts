// concern: keystore-switch
/** Copies and verifies credentials before selecting their destination store. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { ConfigEnvironment } from '../../../shared/config-directory.ts'
import { reclaimAbandonedSecretStaging } from '../../../shared/file-backed-secret-paths.ts'
import {
  KEYSTORE_DEFAULT,
  KEYSTORE_ENV,
  KEYSTORE_VALUES,
  type Keystore,
} from '../../../shared/key-store-constants.ts'
import {
  keychainPlatform,
  probeMachineKeychain,
  SecretStoreError,
  type UsableKeychainProbeResult,
} from '../../../shared/keychain.ts'
import {
  deleteMachineValue,
  readMachineFileValue,
  readMachineValueWithSource,
  setMachineValue,
} from '../../../shared/machine-config.ts'
import {
  clearMachineKeyFromStore,
  readMachineKey,
  writeMachineKey,
} from '../../../shared/machine-key-store.ts'
import {
  clearMachineSigningKeyFromStore,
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
import { type Refusal, refusal, renderRefusal } from '../../../shared/refusal.ts'

const SETTING = 'machine.keystore'
type Operation =
  | { kind: 'set'; value: string }
  | { kind: 'delete' }
  | { kind: 'setup'; value: 'file' }
type Status = 'copied' | 'already there' | 'absent' | 'removed'
type Undo = { name: string; restore: () => void }
type Value = string | { privateKey: Uint8Array }
type Snapshot = {
  name: string
  identity: boolean
  source: Value | null
  destination: Value | null
  refresh: () => Value | null
  readBack: () => Value | null
  write: (value: Value | null) => void
}

function credential<T extends Value>(
  name: string,
  identity: boolean,
  read: (store: Keystore) => T | null,
  write: (store: Keystore, value: T | null) => void,
) {
  return {
    name,
    read,
    capture(source: Keystore) {
      const value = read(source)
      return {
        snapshot(destination: Keystore): Snapshot {
          return {
            name,
            identity,
            source: value,
            destination: read(destination),
            refresh: () => read(source),
            readBack: () => read(destination),
            write: (replacement) => write(destination, replacement as T | null),
          }
        },
      }
    },
  }
}

function credentials(env: ConfigEnvironment) {
  return [
    credential(
      'machine key',
      true,
      (store) => readMachineKey(env, undefined, store),
      (store, key) =>
        key ? writeMachineKey(key, env, undefined, store) : clearMachineKeyFromStore(store, env),
    ),
    credential(
      'machine signing key',
      true,
      (store) => readMachineSigningKey(env, undefined, store),
      (store, key) =>
        key
          ? writeMachineSigningKey(key, env, undefined, store)
          : clearMachineSigningKeyFromStore(store, env),
    ),
    credential(
      'record session token',
      false,
      (store) => readRecordSessionFromStore(store, env),
      (store, token) => writeRecordSessionToStore(token, store, env),
    ),
    credential(
      'record machine key',
      false,
      (store) => readRecordMachineKey(env, undefined, store),
      (store, token) => writeRecordMachineKeyToStore(token, store, env),
    ),
  ]
}

function refused(value: Refusal, cause?: unknown): Error {
  const condition =
    cause === undefined ? value.condition : `${value.condition}: ${errorMessage(cause)}`
  return new Error(
    renderRefusal({ ...value, condition }),
    cause === undefined ? undefined : { cause },
  )
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function operationFailure(value: Refusal, cause: unknown): Error {
  if (cause instanceof SecretStoreError && cause.kind !== 'other') {
    // These classified adapter errors contain fixed Bottega text and an inline remedy.
    const [condition, remedy] = cause.message.split('; ', 2)
    if (remedy) {
      return new Error(
        renderRefusal({
          ...value,
          condition: `${value.condition}: ${condition} (${cause.kind})`,
          remedies: [{ kind: 'edit', text: remedy }],
        }),
        { cause },
      )
    }
  }
  if (
    cause instanceof Error &&
    !/^(?:security |Bun\.secrets )/.test(cause.message) &&
    /\nrefusal: [\w.-]+\ncleared by: /.test(cause.message)
  )
    return cause
  return refused(value, cause)
}

function keychainCause(error: unknown): unknown {
  if (!(error instanceof Error)) return error
  // Read and delete diagnostics can contain arbitrary stderr, including during write verification.
  const failure =
    /^(security (?:find|delete)-generic-password|Bun\.secrets (?:get|delete)) failed with exit code (-?\d+)(?=:|$)/.exec(
      error.message,
    )
  if (!failure) return error
  const kind = error instanceof SecretStoreError ? error.kind : 'other'
  return new Error(`${failure[1]} failed with exit code ${failure[2]} (${kind})`)
}

function unreadable(store: Keystore, platform: string, item?: string, cause?: unknown): Error {
  const remedy =
    store === 'file'
      ? 'restore access to the owner-only files and retry'
      : platform === 'darwin'
        ? 'run security unlock-keychain in this same session and retry'
        : 'start and unlock the Secret Service keyring in this session and retry'
  return operationFailure(
    refusal(
      'keystore-switch.unreadable-store',
      `cannot read ${item ? `${item} from ` : ''}the ${store} keystore`,
      { kind: 'edit', text: remedy },
    ),
    cause,
  )
}

type SetupProbe = UsableKeychainProbeResult & { cause?: unknown }

export function probeSetupKeychain(env: ConfigEnvironment): SetupProbe {
  try {
    const probe = probeMachineKeychain()
    if (!probe.usable) return probe
    for (const item of credentials(env)) item.read('keychain')
    return { usable: true }
  } catch (error) {
    return {
      usable: false,
      kind: error instanceof SecretStoreError ? error.kind : 'other',
      cause: keychainCause(error),
    }
  }
}

export function setupKeychainNeedsFile(
  env: ConfigEnvironment,
  platform: string,
  useDefault: boolean,
  probe: SetupProbe,
): boolean {
  if (probe.usable) return false
  if (
    platform === 'linux' &&
    useDefault &&
    (probe.kind === 'libsecret-missing' || probe.kind === 'no-session-bus') &&
    readRecordSessionStamp(env) === null
  )
    return true
  throw unreadable(
    'keychain',
    platform,
    undefined,
    probe.cause ?? `keychain read probe failed (${probe.kind})`,
  )
}

function same(left: Value | null, right: Value | null): boolean {
  if (left === right) return true
  if (!left || !right || typeof left === 'string' || typeof right === 'string') return false
  return Buffer.from(left.privateKey).equals(right.privateKey)
}

function state(source: Value | null, destination: Value | null): Status {
  if (same(source, destination)) return source === null ? 'absent' : 'already there'
  return source === null ? 'removed' : 'copied'
}

function readItem<T>(name: string, store: Keystore, read: () => T): T {
  try {
    return read()
  } catch (error) {
    throw unreadable(
      store,
      keychainPlatform(),
      name,
      store === 'keychain' ? keychainCause(error) : error,
    )
  }
}

function storeItem(item: Snapshot, value: Value | null, destination: Keystore): void {
  try {
    item.write(value)
  } catch (error) {
    throw operationFailure(
      refusal(
        'keystore-switch.write-failed',
        `could not write ${item.name} to the ${destination} keystore`,
        { kind: 'edit', text: 'restore write access to the destination keystore and retry' },
      ),
      destination === 'keychain' ? keychainCause(error) : error,
    )
  }
}

function verify(item: Snapshot, value: Value | null, destination: Keystore): void {
  if (!same(readItem(item.name, destination, item.readBack), value)) {
    throw refused(
      refusal(
        'keystore-switch.verification-failed',
        `could not verify ${item.name} in the ${destination} keystore`,
        { kind: 'edit', text: 'check storage access and retry' },
      ),
    )
  }
}

function readSetting<T>(read: () => T): T {
  try {
    return read()
  } catch (error) {
    throw operationFailure(
      refusal('keystore-switch.setting-read-failed', 'could not read the keystore setting', {
        kind: 'edit',
        text: 'make machine.toml readable and set machine.keystore to file or keychain, then retry',
      }),
      error,
    )
  }
}

function currentSelection(env: ConfigEnvironment): string {
  try {
    return `${readMachineValueWithSource(SETTING, env).value} keystore is selected now`
  } catch (error) {
    return `could not determine the selected keystore: ${errorMessage(error)}`
  }
}

function restore(actions: Undo[], error: unknown, env: ConfigEnvironment): never {
  const failures: string[] = []
  for (const undo of actions.reverse()) {
    try {
      undo.restore()
    } catch (failure) {
      failures.push(`could not restore ${undo.name}: ${errorMessage(failure)}`)
    }
  }
  if (failures.length) {
    throw refused(
      refusal(
        'keystore-switch.rollback-incomplete',
        `Rollback incomplete. ${currentSelection(env)}.\n${failures.join('\n')}\nSwitch failed`,
        {
          kind: 'edit',
          text: 'follow the remedies above, restore the listed items and check machine.keystore before retrying',
        },
      ),
      error,
    )
  }
  throw error
}

function saveSetting(value: Keystore | undefined, env: ConfigEnvironment): void {
  try {
    if (value === undefined) deleteMachineValue(SETTING, env)
    else setMachineValue(SETTING, value, env)
  } catch (error) {
    throw operationFailure(
      refusal('keystore-switch.setting-write-failed', 'could not save the keystore setting', {
        kind: 'edit',
        text: 'restore write access to machine.toml and retry',
      }),
      error,
    )
  }
}

function writeInitialItem(item: Snapshot, destination: Keystore, undo: Undo[]): void {
  undo.push({
    name: item.name,
    restore: () => {
      // A competing identity write can win after the snapshot. Only remove the key we copied.
      if (item.identity && !same(readItem(item.name, destination, item.readBack), item.source))
        return
      storeItem(item, item.destination, destination)
    },
  })
  storeItem(item, item.source, destination)
}

function refreshTokens(
  items: Snapshot[],
  source: Keystore,
  destination: Keystore,
  undo: Undo[],
  statuses: Map<Snapshot, Status>,
): void {
  for (const item of items.filter((entry) => !entry.identity)) {
    const latest = readItem(item.name, source, item.refresh)
    if (same(latest, item.source)) continue
    if (same(item.source, item.destination))
      undo.push({ name: item.name, restore: () => storeItem(item, item.destination, destination) })
    storeItem(item, latest, destination)
    verify(item, latest, destination)
    statuses.set(item, latest === null ? 'removed' : 'copied')
  }
}

function refreshStamp(env: ConfigEnvironment): void {
  try {
    markRecordIdentityChanged(env)
  } catch (error) {
    throw operationFailure(
      refusal(
        'keystore-switch.stamp-refresh-failed',
        'could not refresh the record session stamp',
        { kind: 'edit', text: 'restore write access to the record session directory and retry' },
      ),
      error,
    )
  }
}

function migrate(
  items: Snapshot[],
  source: Keystore,
  destination: Keystore,
  persist: (undo: Undo[]) => void,
  env: ConfigEnvironment,
): string {
  const undo: Undo[] = []
  const statuses = new Map<Snapshot, Status>()
  try {
    for (const item of items) {
      const status = state(item.source, item.destination)
      statuses.set(item, status)
      if (status !== 'copied' && status !== 'removed') continue
      writeInitialItem(item, destination, undo)
    }
    for (const item of items) verify(item, item.source, destination)
    persist(undo)
    refreshTokens(items, source, destination, undo, statuses)
    refreshStamp(env)
    return items.map((item) => `${item.name}: ${statuses.get(item)}`).join(', ')
  } catch (error) {
    restore(undo, error, env)
  }
}

export function switchKeystore(operation: Operation, env: ConfigEnvironment = process.env) {
  if (env[KEYSTORE_ENV] !== undefined)
    throw refused(
      refusal(
        'keystore-switch.environment-override',
        `${KEYSTORE_ENV} overrides the keystore setting`,
        { kind: 'edit', text: `unset ${KEYSTORE_ENV} and retry the keystore switch` },
      ),
    )
  const selected = readSetting(() => readMachineValueWithSource(SETTING, env))
  const source = selected.value as Keystore
  const target = operation.kind === 'delete' ? KEYSTORE_DEFAULT : operation.value
  const destination = KEYSTORE_VALUES.find((value) => value === target)
  if (!destination)
    throw refused(
      refusal(
        'keystore-switch.invalid-destination',
        `key ${SETTING} must be one of ${KEYSTORE_VALUES.join(', ')}`,
        { kind: 'edit', text: `choose ${KEYSTORE_VALUES.join(' or ')} and retry` },
      ),
    )
  if (source === destination) return { value: source, message: `${source} keystore already in use` }

  try {
    reclaimAbandonedSecretStaging(env)
  } catch (error) {
    throw operationFailure(
      refusal('keystore-switch.staging-failed', 'could not prepare secret staging directories', {
        kind: 'edit',
        text: 'restore owner-only access to the staging directories and retry',
      }),
      error,
    )
  }

  const recorded = readSetting(() => readMachineFileValue(SETTING, env)) as Keystore | undefined
  const fallback =
    operation.kind === 'setup' &&
    source === 'keychain' &&
    setupKeychainNeedsFile(
      env,
      keychainPlatform(),
      selected.source.kind === 'default',
      probeSetupKeychain(env),
    )
  const snapshot = fallback ? [] : snapshots(env, source, destination)
  const empty = snapshot.every((item) => item.source === null)
  const detail = migrate(
    empty ? [] : snapshot,
    source,
    destination,
    (undo) => {
      saveSetting(operation.kind === 'delete' ? undefined : destination, env)
      undo.push({ name: SETTING, restore: () => saveSetting(recorded, env) })
    },
    env,
  )
  return {
    value: destination,
    message: fallback
      ? `file keystore chosen because no usable keychain was found. No items copied. This machine may need a new machine key. Run ${PLATFORM_SLUG} machine config machine init --space <slug>`
      : `Switched to the ${destination} keystore. ${empty ? describeEmptySource(snapshot) : detail}`,
  }
}

function snapshots(env: ConfigEnvironment, source: Keystore, destination: Keystore): Snapshot[] {
  const items = credentials(env).map((item) => ({
    name: item.name,
    capture: readItem(item.name, source, () => item.capture(source)),
  }))
  const result = items.map((item) =>
    readItem(item.name, destination, () => item.capture.snapshot(destination)),
  )
  if (result.every((item) => item.source === null)) return result
  for (const item of result) {
    if (item.identity && item.destination !== null && !same(item.source, item.destination)) {
      throw refused(
        refusal(
          'keystore-switch.different-identity',
          `the destination contains a different ${item.name}`,
          {
            kind: 'edit',
            text: 'select a store with the same identity or restore the source identity from its backup',
          },
        ),
      )
    }
  }
  return result
}

function describeEmptySource(items: Snapshot[]): string {
  const detail = items.map(
    (item) => `${item.name}: ${item.destination === null ? 'absent' : 'already there'}`,
  )
  return `No items copied. ${detail.join(', ')}`
}
