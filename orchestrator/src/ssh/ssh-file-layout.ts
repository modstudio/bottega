// concern: local SSH file layout
/** Canonical SSH basenames for rendering, disk access and confinement. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'

export const managedSshFiles = {
  config: 'config',
  authorizedKeys: 'authorized_keys',
  hosts: `${PLATFORM_SLUG}_hosts`,
  knownHosts: `known_hosts_${PLATFORM_SLUG}`,
} as const

export const machineSshKey = 'machines_ed25519'
