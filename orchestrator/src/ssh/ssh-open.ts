// concern: interactive SSH adapter
/** Opens SSH using only the local generated host configuration. */

import { readFileSync } from 'node:fs'
import { constants } from 'node:os'
import { join } from 'node:path'
import { startParentBound } from '../../../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { bottegaEntryArgv } from '../../../shared/self-spawn.ts'
import { managedSshFiles } from './ssh-file-layout.ts'
import { planSshOpen, refreshRemedy, sshWakeArgv } from './ssh-open-policy.ts'

export async function openSsh(
  destination: string,
  command: readonly string[],
  env: Record<string, string | undefined> = process.env,
  platformBin?: string,
): Promise<number> {
  if (!env.HOME) throw new Error('HOME is unset; set HOME before opening SSH')
  const path = join(env.HOME, '.ssh', managedSshFiles.hosts)
  let contents: string
  try {
    contents = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    throw new Error(`SSH host files have not been written; ${refreshRemedy}`)
  }
  const { argv, wakeMachineId } = planSshOpen(path, contents, destination, command)
  if (wakeMachineId) await wakeBeforeOpen(wakeMachineId, env, platformBin)
  const child = startParentBound(argv, { name: 'interactive SSH', env, inheritStdio: true })
  const code = await child.exited
  return child.signalCode
    ? 128 + (constants.signals[child.signalCode as keyof typeof constants.signals] ?? 0)
    : code
}

async function wakeBeforeOpen(
  machineId: string,
  env: Record<string, string | undefined>,
  platformBin = bottegaEntryArgv(PLATFORM_SLUG)[0]!,
): Promise<void> {
  try {
    const wake = startParentBound(sshWakeArgv(platformBin, machineId), {
      name: 'SSH machine wake',
      env,
      inheritStdio: true,
    })
    await wake.exited
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    console.error(
      `SSH wake could not start: ${reason.replace(/[\r\n]+/g, ' ')}; retry ${PLATFORM_SLUG} machine wake ${machineId}`,
    )
  }
}
