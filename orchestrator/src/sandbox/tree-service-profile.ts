// concern: service-only SRT policy derived from the writer profile

import { resolve } from 'node:path'
import { type SandboxRuntimeConfig, writerProfile } from './sandbox.ts'

/** Writer-style confinement for a service launched on behalf of one tree. */
export function treeServiceProfile(
  input: Omit<Parameters<typeof writerProfile>[0], 'askAddress'> & { logDirectory: string },
): SandboxRuntimeConfig {
  const profile = writerProfile(input)
  return {
    ...profile,
    network: {
      ...profile.network,
      // SRT has no per-port bind policy. The architect ruled that this service-only
      // profile may bind loopback-wide; the worker's own writer profile stays false.
      allowLocalBinding: true,
    },
    filesystem: {
      ...profile.filesystem,
      allowWithinDeny: [...profile.filesystem.allowWithinDeny, resolve(input.logDirectory)],
      allowWrite: [...profile.filesystem.allowWrite, resolve(input.logDirectory)],
    },
  }
}
