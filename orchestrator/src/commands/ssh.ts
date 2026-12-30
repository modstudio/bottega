// concern: SSH command adapters
/** Registers SSH verbs without owning host policy. */

import { type Command, Option } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { repeatable } from '../../../shared/cli-repeat-guard.ts'
import { KNOWN_HARNESS_EXECUTABLES } from '../harness-session/harness-session-decision.ts'
import { rawArgv } from './support.ts'

function approvalOption() {
  return new Option(
    '--approval <mode>',
    `choose none or ask for an external login; ask starts when each machine applies settings at session start or with ${PLATFORM_SLUG} machine settings apply; Claude Code sessions opened before the ask rules were applied are refused until restarted`,
  ).choices(['none', 'ask'])
}

function addressOption(description: string) {
  return repeatable(
    new Option('--address <network=address>', description).argParser(
      (address: string, previous: string[] = []) => [...previous, address],
    ),
  )
}

export function registerSshCommands(
  program: Command,
  presentation: { log(value: string): void; setExitCode(value: number): void },
): void {
  const ssh = program.command('ssh').description('manage and open signed SSH hosts')
  ssh
    .command('list')
    .description('list signed SSH hosts accepted from the record')
    .option('--json', 'write the host verdicts as JSON')
    .allowExcessArguments(false)
    .action(async (options) =>
      (await import('../ssh/ssh-list.ts')).sshListCommand({
        json: Boolean(options.json),
        log: presentation.log,
        setExitCode: presentation.setExitCode,
      }),
    )
  ssh
    .command('open <destination> [command...]')
    .description('open a login shell or run a command on an accepted SSH host')
    .addHelpText(
      'after',
      `\nExample\n  ${PLATFORM_SLUG} ssh open ops@box -- uname -a\n\nIf the host files are missing, run ${PLATFORM_SLUG} machine update. For an unknown host or login, choose from the names printed. For this machine, use the local shell. Separate remote commands with --.\n\nAn ask login prompts in supported Claude Code sessions started after the rules were applied. Sessions that were already open are refused until restarted. Scripts, bash -c, and hops through another machine can reach a login without a chat prompt. Unattended work can wait for approval or fail.`,
    )
    .action(async (destination: string, command: string[], _options, invoked: Command) => {
      if (command.length && rawArgv(invoked)[3] !== '--') {
        throw new Error('separate the destination and remote command with --')
      }
      const { openSsh } = await import('../ssh/ssh-open.ts')
      presentation.setExitCode(await openSsh(destination, command))
    })
  ssh
    .command('approval-check <login>', { hidden: true })
    .description(
      `check SSH approval for ${KNOWN_HARNESS_EXECUTABLES.join(', ')}; unrecognized tools look like terminal callers`,
    )
    .allowExcessArguments(false)
    .action(async (login: string) => {
      const { sshApprovalRefusal } = await import('../ssh/ssh-approval-check.ts')
      const reason = sshApprovalRefusal(login)
      if (reason) console.error(reason)
      presentation.setExitCode(reason ? 1 : 0)
    })
  registerExternalSshCommands(ssh, presentation.log)
}

function registerExternalSshCommands(ssh: Command, log: (value: string) => void) {
  ssh
    .command('add <user@name>')
    .description('register or repair an external login after a fresh machine-key login succeeds')
    .addOption(addressOption('declare a server address (repeatable)'))
    .addOption(approvalOption())
    .option('--machines <name,...|all>', 'choose the permitted machines')
    .option('--host-key <SHA256:...>', 'confirm the new server ed25519 fingerprint')
    .option(
      '--via <destination>',
      'use an existing login as the same remote user with its normal SSH configuration and approval check',
    )
    .addHelpText(
      'after',
      `\nExample\n  ${PLATFORM_SLUG} ssh add ops@box --via ops@laptop\n\nIf the machine key is refused, use --via with a working login as the same user. For a new server, supply --address and --machines. Without a terminal, confirm the fingerprint using --host-key.`,
    )
    .allowExcessArguments(false)
    .action(async (destination: string, options) =>
      (await import('../ssh/ssh-external.ts')).editExternalSsh({
        ...options,
        verb: 'add',
        destination,
        log,
      }),
    )
  ssh
    .command('set <user@name>')
    .description('update an external login or its server addresses')
    .addOption(addressOption('replace the server address list (repeatable)'))
    .addOption(approvalOption())
    .option('--machines <name,...|all>', 'replace the permitted machines')
    .option('--default', 'make this login the server default')
    .option(
      '--via <destination>',
      'use an existing login as the same remote user with its normal SSH configuration and approval check',
    )
    .addHelpText(
      'after',
      `\nExample\n  ${PLATFORM_SLUG} ssh set ops@box --approval ask\n\nChanges to approval alone are saved without writing remote keys. Other changes require a machine that can prove the resulting login. Update a machine address via machine.ssh.addresses. A server replacement address must present the stored host key. If that key changed, remove or forget the server and add it again. If the machine key is refused, use --via as the same user.`,
    )
    .allowExcessArguments(false)
    .action(async (destination: string, options) =>
      (await import('../ssh/ssh-external.ts')).editExternalSsh({
        ...options,
        verb: 'set',
        destination,
        log,
      }),
    )
  ssh
    .command('remove <[user@]name>')
    .description('take the managed keys off an external login or server and remove its record')
    .option(
      '--forget',
      'drop the record and leave the remote keys in place, including for a refused server entry',
    )
    .option(
      '--via <destination>',
      'use an existing login as the same remote user with its normal SSH configuration and approval check',
    )
    .addHelpText(
      'after',
      `\nExample\n  ${PLATFORM_SLUG} ssh remove ops@box\n\nFor an unreachable login, use --forget to drop only its record. For a refused server entry, use the bare server name with --forget to clear the record. With --via, name one login. The managed machine login cannot be removed here.`,
    )
    .allowExcessArguments(false)
    .action(async (destination: string, options) =>
      (await import('../ssh/ssh-external.ts')).editExternalSsh({
        ...options,
        verb: 'remove',
        destination,
        log,
      }),
    )
}
