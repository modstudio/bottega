// concern: record-api-config-contract
/** Declares the hosted config route service port. */

import type {
  ConfigEntry,
  ConfigScope,
  ConfigSecret,
  ConfigSecretMetadata,
  ConfigTenant,
  ConfigWrapInput,
  DataKey,
} from './record-config.ts'
import type { ConfigValueRecord, ConfigValueWrite } from './record-config-value.ts'
import type { MachineJoinMailbox } from './record-machine-join.ts'
import type { MachineKey } from './record-machine-key-registration.ts'

type Tenant = Omit<ConfigTenant, 'spaceIds'> & { spaceIds: string[] }
export type RecordConfigRouteDeps = {
  listConfigValues(
    input: Tenant & {
      projectId?: string | null
      path?: string
      mode?: string
      environment?: string
      limit: number
      after: string | null
    },
  ): Promise<ConfigValueRecord[]>
  getConfigValue(
    input: Tenant & Pick<ConfigValueWrite, 'path' | 'mode' | 'environment' | 'scope' | 'projectId'>,
  ): Promise<ConfigValueRecord | null>
  putConfigValue(input: Tenant & ConfigValueWrite): Promise<ConfigValueRecord & { behind?: number }>
  deleteConfigValue(
    input: Tenant &
      Pick<ConfigValueWrite, 'path' | 'mode' | 'environment' | 'scope' | 'projectId'> & {
        expectedRowVersion: number
      },
  ): Promise<void>
  listConfigEntries(input: Tenant & { environment?: string }): Promise<ConfigEntry[]>
  getConfigEntry(
    input: Tenant & { key: string; environment: string; scope: ConfigScope },
  ): Promise<ConfigEntry | null>
  putConfigEntry(
    input: Tenant & {
      key: string
      environment: string
      scope: ConfigScope
      value: string
      expectedRowVersion: number | null
    },
  ): Promise<ConfigEntry>
  deleteConfigEntry(
    input: Tenant & {
      key: string
      environment: string
      scope: ConfigScope
      expectedRowVersion: number
    },
  ): Promise<void>
  listConfigSecrets(
    input: Tenant & {
      environment?: string
      provider?: string
      name?: string | null
      limit: number
      after: string | null
    },
  ): Promise<ConfigSecretMetadata[]>
  getConfigSecret(
    input: Tenant & {
      key: string
      environment: string
      scope: ConfigScope
      projectId?: string | null
    },
  ): Promise<ConfigSecret | null>
  putConfigSecret(
    input: Tenant & {
      key: string
      environment: string
      scope: ConfigScope
      dekId: string
      envelope: Uint8Array
      expectedRowId?: string
      expectedRowVersion: number | null
      projectId?: string | null
      provider?: string | null
      type?: string | null
      hint?: string | null
      mode?: string | null
      reachSpaceIds?: string[] | null
    },
  ): Promise<ConfigSecretMetadata>
  deleteConfigSecret(
    input: Tenant & {
      key: string
      environment: string
      scope: ConfigScope
      expectedRowVersion: number
      projectId?: string | null
    },
  ): Promise<void>
  currentDataKey(input: Tenant & { recipientKeyId: string }): Promise<DataKey | null>
  listDataKeys(input: Tenant): Promise<DataKey[]>
  getDataKey(input: Tenant & { dekId: string; recipientKeyId: string }): Promise<DataKey | null>
  createDataKey(
    input: Tenant & { dekId: string; version: number; wraps: ConfigWrapInput[] },
  ): Promise<{ id: string; version: number }>
  addDataKeyWraps(input: Tenant & { dekId: string; wraps: ConfigWrapInput[] }): Promise<number>
  retireDataKey(input: Tenant & { dekId: string }): Promise<{ retired: boolean; waiting: number }>
  deleteDataKeyWraps(input: Tenant & { recipientKeyId: string }): Promise<void>
  listMachineKeys(input: Tenant): Promise<MachineKey[]>
  registerMachineKey(
    input: Tenant & {
      keyId: string
      publicKey: Uint8Array
      signingPublicKey?: Uint8Array
      label: string
    },
  ): Promise<MachineKey>
  revokeMachineKey(input: Tenant & { keyId: string }): Promise<void>
  readMachineTrustLog(
    input: Tenant & { limit: number; after: number | null },
  ): Promise<{ entries: Uint8Array[]; nextCursor: number | null }>
  appendMachineTrustLogEntry(
    input: Tenant & { expectedHead: Uint8Array | null; entry: Uint8Array },
  ): Promise<Uint8Array>
  allocateMachineJoinNameplate(input: Tenant): Promise<{ nameplate: string; expiresAt: string }>
  postMachineJoinMessage(
    input: Tenant & { nameplate: string; side: string; phase: string; body: Uint8Array },
  ): Promise<void>
  readMachineJoinMessages(
    input: Tenant & { nameplate: string; side: string },
  ): Promise<MachineJoinMailbox>
  failMachineJoinNameplate(input: Tenant & { nameplate: string; side: string }): Promise<void>
}
