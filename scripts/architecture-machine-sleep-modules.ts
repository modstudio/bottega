// concern: architecture-manifest
/** Machine-sleep module allowlists, kept beside the root manifest to preserve its ceiling. */
import { dirname, normalize } from 'node:path'

type MachineSleepModule = { file: string; allowed: string[] }

const module = (file: string, allowed: string[]): MachineSleepModule => ({
  file,
  allowed: allowed.map((target) =>
    target.startsWith('.') ? normalize(`${dirname(file)}/${target}`) : target,
  ),
})

export const machineSleepModules: MachineSleepModule[] = [
  module('orchestrator/src/machine-sleep/hetzner-client.ts', [
    'zod',
    '../../../shared/bounded-fetch.ts',
    '../../../shared/brand.ts',
    '../../../shared/refusal.ts',
    '../config/credential-service.ts',
  ]),
]
