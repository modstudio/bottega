// concern: read the generated SSH hosts file
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { StateEnvironment } from '../../../shared/state-directory.ts'
import { managedSshFiles } from './ssh-file-layout.ts'

export function readSshApprovalHosts(env: StateEnvironment) {
  if (!env.HOME) throw new Error('HOME required to read SSH approval hosts')
  const path = join(env.HOME, '.ssh', managedSshFiles.hosts)
  try {
    return { path, text: readFileSync(path, 'utf8') }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}
