// concern: SSH command adapters
/** Registers SSH inspection verbs without owning host policy. */

import type { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { rawArgv } from './support.ts'

export function registerSshCommands(
  program: Command,
  presentation: { log(value: string): void; setExitCode(value: number): void },
): void {
  const ssh = program.command('ssh').description('list and open signed SSH hosts')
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
      `\nExample\n  ${PLATFORM_SLUG} ssh open user@host -- uname -a\n\nIf the host files are missing, run ${PLATFORM_SLUG} machine update. For an unknown host or login, choose from the names printed. For this machine, use the local shell. Separate remote commands with --.`,
    )
    .action(async (destination: string, command: string[], _options, invoked: Command) => {
      if (command.length && rawArgv(invoked)[3] !== '--') {
        throw new Error('separate the destination and remote command with --')
      }
      const { openSsh } = await import('../ssh/ssh-open.ts')
      presentation.setExitCode(await openSsh(destination, command))
    })
}
