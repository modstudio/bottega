// concern: interactive SSH adapter
/** Opens SSH using only the local generated host configuration. */

import { constants } from 'node:os'
import { startParentBound } from '../../../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { bottegaEntryArgv } from '../../../shared/self-spawn.ts'
import { readSshApprovalHosts } from './ssh-hosts-file.ts'
import { planSshOpen, refreshRemedy, sshWakeArgv } from './ssh-open-policy.ts'

export async function openSsh(
  destination: string,
  command: readonly string[],
  env: Record<string, string | undefined> = process.env,
  platformBin?: string,
): Promise<number> {
  if (!env.HOME) throw new Error('HOME is unset; set HOME before opening SSH')
  const file = readSshApprovalHosts(env)
  if (!file) throw new Error(`SSH host files have not been written; ${refreshRemedy}`)
  const { argv, wakeMachineId } = planSshOpen(file.path, file.text, destination, command)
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
