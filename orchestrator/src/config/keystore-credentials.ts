// concern: keystore-credentials
/** Binds the four credentials to their store-specific readers and writers. */

import type { ConfigEnvironment } from '../../../shared/config-directory.ts'
import type { Keystore } from '../../../shared/key-store-constants.ts'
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
  readRecordSessionFromStore,
  writeRecordSessionToStore,
} from '../../../shared/record-session.ts'

export type Value = string | { privateKey: Uint8Array }
export type Snapshot = {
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

export function credentials(env: ConfigEnvironment) {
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
