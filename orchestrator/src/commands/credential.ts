// concern: credential-commands
/** Owns the public credential grammar and adapts it to hosted sealed configuration. */

import type { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { CREDENTIAL_ENVIRONMENTS, CREDENTIAL_MODES } from '../../../shared/credential.ts'
import { CREDENTIAL_SLOTS } from '../config/credential-presentation.ts'

function retiredCredential(verb: string, remedy: string): never {
  throw new Error(`${PLATFORM_SLUG} credential ${verb} is retired; use ${remedy}`)
}

function retiredBindingOptions(
  command: Command,
  includeShared = true,
  includeAccount = true,
): Command {
  command.option('--project <name>', 'bind to a registered project')
  command.option('--space <slug>', 'bind to a record space')
  if (includeAccount) command.option('--account', 'bind to the caller account')
  if (includeShared) command.option('--shared', 'use the shared payer instead of personal')
  return command
    .option('--mode <mode>', CREDENTIAL_MODES.join(' or '))
    .option('--env <environment>', CREDENTIAL_ENVIRONMENTS.join(' or '))
}

export function registerCredentialCommands(program: Command): void {
  const credential = program.command('credential').description('manage typed provider credentials')
  retiredBindingOptions(credential.command('set [provider/type]'))
    .description(`retired; use ${PLATFORM_SLUG} config set <path>`)
    .option('--reach <spaces>', 'all or comma-separated space slugs')
    .action(() => retiredCredential('set', `${PLATFORM_SLUG} config set <path>`))
  retiredBindingOptions(credential.command('delete [provider/type]'))
    .description(`retired; use ${PLATFORM_SLUG} config delete <path>`)
    .action(() => retiredCredential('delete', `${PLATFORM_SLUG} config delete <path>`))
  retiredBindingOptions(credential.command('list'), false)
    .description(`retired; use ${PLATFORM_SLUG} config list`)
    .action(() => retiredCredential('list', `${PLATFORM_SLUG} config list`))
  retiredBindingOptions(credential.command('prefer [provider/type]'), false, false)
    .description(`retired; use ${PLATFORM_SLUG} config set <path>`)
    .option('--use <slot>', CREDENTIAL_SLOTS.join(' or '))
    .option('--clear', 'clear the preference')
    .action(() =>
      retiredCredential(
        'prefer',
        `${PLATFORM_SLUG} config set <path> --mode live|test|default; the preference is now expressed by which row exists at the narrower personal-over-shared scope`,
      ),
    )
  retiredBindingOptions(credential.command('reach [provider/type]'), false)
    .description(`retired; use ${PLATFORM_SLUG} config set <path> --account --reach <spaces>`)
    .option('--spaces <spaces>', 'all or comma-separated space slugs')
    .action(() =>
      retiredCredential('reach', `${PLATFORM_SLUG} config set <path> --account --reach <spaces>`),
    )
  credential
    .command('resolve [provider/type] [argv...]')
    .option('--project <name>', 'resolve for a registered project')
    .option('--mode <mode>', CREDENTIAL_MODES.join(' or '))
    .option('--env <environment>', CREDENTIAL_ENVIRONMENTS.join(' or '))
    .option('--reveal-to-env <variable>', 'run argv with the plaintext in this variable')
    .description(
      `retired; use ${PLATFORM_SLUG} config get <path> or ${PLATFORM_SLUG} config run --path <path> -- <command>`,
    )
    .action((_name, _argv, options: { revealToEnv?: string }) =>
      retiredCredential(
        'resolve',
        options.revealToEnv
          ? `${PLATFORM_SLUG} config run --path <path> -- <command>`
          : `${PLATFORM_SLUG} config get <path>`,
      ),
    )
}
