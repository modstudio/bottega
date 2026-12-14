// concern: config-value-address
/** Owns the canonical stored config address and exact-address comparison. */

import type {
  ConfigProject,
  ConfigValueAddress,
  ListedConfig,
  SelectedConfig,
} from '../../../shared/config-store-read.ts'

export type ConfigAddressScope = 'personal' | 'shared'

export function configValueAddress(input: {
  path: string
  scope: ConfigAddressScope
  project: ConfigProject
  mode?: 'live' | 'test' | 'default'
  environment?: 'local'
}): ConfigValueAddress {
  return {
    path: input.path,
    scope: input.scope === 'personal' ? 'user' : 'space',
    projectId: input.project.id,
    mode: input.mode ?? 'default',
    environment: input.environment ?? 'local',
  }
}

type AddressedConfig = Pick<
  ListedConfig | SelectedConfig,
  'ownerSpaceId' | 'path' | 'scope' | 'projectId' | 'mode' | 'environment'
>

export function sameConfigValueAddress(left: AddressedConfig, right: AddressedConfig): boolean {
  const address = (row: AddressedConfig) =>
    configValueAddress({
      path: row.path,
      scope: row.scope === 'user' ? 'personal' : 'shared',
      project: {
        id: row.projectId,
        spaceId: row.ownerSpaceId,
        destinationSpaceId: row.ownerSpaceId,
      },
      mode: row.mode as 'live' | 'test' | 'default',
      environment: row.environment as 'local',
    })
  const leftAddress = address(left)
  const rightAddress = address(right)
  return (
    left.ownerSpaceId === right.ownerSpaceId &&
    Object.entries(leftAddress).every(
      ([key, value]) => rightAddress[key as keyof ConfigValueAddress] === value,
    )
  )
}
