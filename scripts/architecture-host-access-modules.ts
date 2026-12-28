// concern: architecture-manifest
/** Host access module declarations, split out to keep the root and record manifests below their ceilings. */
import { machineSleepModules } from './architecture-machine-sleep-modules.ts'
import { sshModules } from './architecture-ssh-modules.ts'

export const hostAccessModules = [...machineSleepModules, ...sshModules]
