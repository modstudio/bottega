// concern: machine join, approval, anchoring, and recovery command grammar

import type { Command } from 'commander'
import { requestedSpace } from '../../../shared/command-space.ts'
import { machineCommandSpace } from '../config/machine-command-space.ts'
import { log } from './support.ts'

const ttyPorts = () => ({
  inputIsTTY: process.stdin.isTTY === true,
  outputIsTTY: process.stdout.isTTY === true,
})

const retireUnusedDefaultLocalProjectAfterBind = async () =>
  (
    await import('../project/default-local-project-retirement.ts')
  ).attemptDefaultLocalProjectRetirement({ log })

function registerJoinStatus(joinCommand: Command): void {
  joinCommand
    .command('status')
    .description(
      'show, per record space, whether this machine is registered and trusted, and the ordered next commands',
    )
    .action(async () => {
      const { machineJoinStatus } = await import('../setup/machine-join-status.ts')
      const status = await machineJoinStatus(undefined, requestedSpace())
      for (const line of status.lines) log(line)
      if (!status.allTrusted) process.exitCode = 1
    })
}

function registerApprove(machine: Command): void {
  machine
    .command('approve <code...>')
    .description('approve a joining machine with its pairing code')
    .option(
      '--all-spaces',
      "approve in every record space of the signed-in account, relaying through this machine's pinned home space",
    )
    .action(async (code: string[], options) => {
      const all = await import('../config/machine-approve-all.ts')
      const refusal = all.allSpacesOptionRefusal({ ...options, space: requestedSpace() })
      if (refusal) throw new Error(refusal)
      const [{ hostedConfigClient }, join] = await Promise.all([
        import('../config/hosted-config-call-outcome.ts'),
        import('../config/machine-join.ts'),
      ])
      const client = hostedConfigClient()
      if (options.allSpaces) {
        const relay = await all.homeRelaySpace(client)
        const approvedAll = await all.machineApproveAllSpaces(code.join('-'), relay, {
          client,
          env: process.env,
          output: log,
          warn: console.error,
        })
        log(`approved ${approvedAll.label} (${approvedAll.keyId}) in every space`)
        return
      }
      const selected = await machineCommandSpace('machine approve', client, requestedSpace())
      const approved = await join.machineApprove(code.join('-'), selected, {
        client,
        env: process.env,
        output: log,
        warn: console.error,
      })
      log(`approved ${approved.label} (${approved.keyId})`)
      if (!approved.anchored) log(join.unanchoredApprovalNotice(selected.slug))
    })
}

export function registerMachineJoinCommands(machine: Command): void {
  const joinCommand = machine
    .command('join')
    .description('print a pairing code and wait for an approved machine')
    .action(async () => {
      const [{ hostedConfigClient }, { machineJoin }] = await Promise.all([
        import('../config/hosted-config-call-outcome.ts'),
        import('../config/machine-join.ts'),
      ])
      const client = hostedConfigClient()
      const selected = await machineCommandSpace('machine join', client, requestedSpace())
      const approved = await machineJoin(selected, { client, env: process.env, output: log })
      await retireUnusedDefaultLocalProjectAfterBind()
      log(`approved by ${approved.label} (${approved.keyId})`)
    })
  registerJoinStatus(joinCommand)
  registerApprove(machine)
  machine
    .command('anchor')
    .description('anchor this record space machine trust log')
    .action(async () => {
      const [{ createInterface }, { hostedConfigClient }, anchor] = await Promise.all([
        import('node:readline/promises'),
        import('../config/hosted-config-call-outcome.ts'),
        import('../config/trust-log-anchor.ts'),
      ])
      const client = hostedConfigClient()
      const selected = await machineCommandSpace('machine anchor', client, requestedSpace())
      await anchor.machineAnchor(selected, {
        client,
        env: process.env,
        ...ttyPorts(),
        output: log,
        confirm: async () => {
          const terminal = createInterface({ input: process.stdin, output: process.stdout })
          try {
            return anchor.recoveryWordsConfirmed(
              await terminal.question(anchor.RECOVERY_WORDS_CONFIRMATION_PROMPT),
            )
          } finally {
            terminal.close()
          }
        },
      })
    })
  machine
    .command('recover')
    .description('recover this machine into a record space machine trust log')
    .action(async () => {
      const [{ hostedConfigClient }, { machineRecover }, { promptHidden }] = await Promise.all([
        import('../config/hosted-config-call-outcome.ts'),
        import('../config/trust-log-anchor.ts'),
        import('./hidden-prompt.ts'),
      ])
      const client = hostedConfigClient()
      const selected = await machineCommandSpace('machine recover', client, requestedSpace())
      await machineRecover(selected, {
        client,
        env: process.env,
        ...ttyPorts(),
        output: log,
        promptWords: () =>
          promptHidden(
            'Recovery words: ',
            'recovery words prompt ended before words were entered',
            process.stdin,
            process.stderr,
          ),
      })
    })
}
