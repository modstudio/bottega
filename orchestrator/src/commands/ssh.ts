// concern: SSH command adapters
/** Registers SSH inspection verbs without owning host policy. */

import type { Command } from 'commander'

export function registerSshCommands(
  program: Command,
  presentation: { log(value: string): void; setExitCode(value: number): void },
): void {
  const ssh = program.command('ssh').description('inspect signed SSH host entries')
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
}
