// concern: local OpenSSH command-match capability detection

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startBoundedSync } from '../../../shared/bounded-process.ts'
import { sshWakeCommandCondition } from './ssh-open-policy.ts'

export function sshSupportsCommandMatch(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    const directory = mkdtempSync(join(tmpdir(), 'ssh-command-match-'))
    try {
      const config = join(directory, 'config')
      writeFileSync(config, `Match ${sshWakeCommandCondition}\n`, { mode: 0o600 })
      return (
        startBoundedSync(['ssh', '-G', '-F', config, 'probe.invalid'], {
          budget: 'sandbox-probe',
          env,
        }).exitCode === 0
      )
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  } catch {
    return false
  }
}
