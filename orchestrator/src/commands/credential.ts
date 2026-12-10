// concern: credential-commands
/** Owns the public credential grammar and adapts it to hosted sealed configuration. */

import type { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  CREDENTIAL_ENVIRONMENTS,
  CREDENTIAL_MODES,
  type CredentialMetadataFields,
  type CredentialMode,
  credentialIdentityPath,
} from '../../../shared/credential.ts'
import { RECORD_ACTIVE_SPACE_REMEDY, recordSpaceMembershipRefusal } from '../../../shared/record-remedies.ts'
import {
  parseRecordSpaceMemberships,
  recordSpaceMembership,
} from '../../../shared/record-space-membership.ts'
import { CREDENTIAL_SLOTS } from '../config/credential-presentation.ts'

type BindingOptions = {
  project?: string
  space?: string
  account?: boolean
}

export function validateBindingExclusivity(options: BindingOptions): void {
  if (
    [options.project !== undefined, options.space !== undefined, options.account === true].filter(
      Boolean,
    ).length > 1
  )
    throw new Error('--account, --project, and --space are mutually exclusive')
}

async function bindingAddress(options: BindingOptions): Promise<{
  projectId: string | null
  projectName?: string
  spaceName: string
  destinationSpaceId: string
}> {
  const [{ configClient }, credentialService, { projectByName }] = await Promise.all([
    import('../../../shared/config-client.ts'),
    import('../config/credential-service.ts'),
    import('../project/projects.ts'),
  ])
  validateBindingExclusivity(options)
  const client = configClient()
  const project = options.project ? projectByName(options.project) : null
  if (options.project && !project) throw new Error(`no project ${options.project}`)
  if (project) return credentialService.projectCredentialBinding(project, client)
  if (options.account) return credentialService.accountCredentialBinding(client)
  const who = await client.whoami()
  const memberships = parseRecordSpaceMemberships(who.memberships)
  const destinationSpaceId = options.space
    ? recordSpaceMembership(options.space, memberships)?.spaceId
    : who.activeSpaceId
  if (!destinationSpaceId) {
    if (options.space) throw new Error(recordSpaceMembershipRefusal(options.space))
    throw new Error(RECORD_ACTIVE_SPACE_REMEDY)
  }
  const membership = recordSpaceMembership(destinationSpaceId, memberships)
  if (!membership) throw new Error(recordSpaceMembershipRefusal(destinationSpaceId))
  return {
    projectId: null,
    projectName: undefined,
    spaceName: membership.slug,
    destinationSpaceId,
  }
}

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
  retiredBindingOptions(credential.command('set <provider/type>'))
    .description('set a credential from standard input')
    .option('--reach <spaces>', 'all or comma-separated space slugs')
    .action(() => retiredCredential('set', `${PLATFORM_SLUG} config set <path>`))
  retiredBindingOptions(credential.command('delete <provider/type>'))
    .description('delete a credential')
    .action(() => retiredCredential('delete', `${PLATFORM_SLUG} config delete <path>`))
  retiredBindingOptions(credential.command('list'), false)
    .description('list credential metadata and masked hints')
    .action(() => retiredCredential('list', `${PLATFORM_SLUG} config list`))
  retiredBindingOptions(credential.command('prefer <provider/type>'), false, false)
    .description('set or clear a payer preference')
    .option('--use <slot>', CREDENTIAL_SLOTS.join(' or '))
    .option('--clear', 'clear the preference')
    .action(() =>
      retiredCredential(
        'prefer',
        `${PLATFORM_SLUG} config set <path> --mode live|test|default; the preference is now expressed by which row exists at the narrower personal-over-shared scope`,
      ),
    )
  retiredBindingOptions(credential.command('reach <provider/type>'), false)
    .description('change an account credential reach')
    .option('--spaces <spaces>', 'all or comma-separated space slugs')
    .action(() =>
      retiredCredential(
        'reach',
        `${PLATFORM_SLUG} config set <path> --account --reach <spaces>`,
      ),
    )
  credential
    .command('resolve <provider/type> [argv...]')
    .option('--project <name>', 'resolve for a registered project')
    .option('--mode <mode>', CREDENTIAL_MODES.join(' or '))
    .option('--env <environment>', CREDENTIAL_ENVIRONMENTS.join(' or '))
    .option('--reveal-to-env <variable>', 'run argv with the plaintext in this variable')
    .description('show which credential would pay for a project')
    .action((_name, _argv, options: { revealToEnv?: string }) =>
      retiredCredential(
        'resolve',
        options.revealToEnv
          ? `${PLATFORM_SLUG} config run --path <path> -- <command>`
          : `${PLATFORM_SLUG} config get <path>`,
      ),
    )
}

type TypedCredentialMetadataList = (
  spaceId: string,
  filters?: { account?: boolean },
) => Promise<
  readonly (Pick<CredentialMetadataFields, 'provider' | 'name' | 'type'> & {
    mode: CredentialMode
  })[]
>

export async function typedCredentialPathsForSpaces(
  destinationSpaceId: string,
  personalSpaceId: string,
  listCredentials: TypedCredentialMetadataList,
): Promise<Array<{ path: string; mode: CredentialMode }>> {
  const rows =
    destinationSpaceId === personalSpaceId
      ? await listCredentials(destinationSpaceId)
      : (
          await Promise.all([
            listCredentials(destinationSpaceId),
            listCredentials(personalSpaceId, { account: true }),
          ])
        ).flat()
  return rows.map((row) => ({
    path: credentialIdentityPath(row.provider, row.name, row.type),
    mode: row.mode,
  }))
}

export async function typedCredentialPathsForCaller(): Promise<
  Array<{ path: string; mode: CredentialMode }>
> {
  const { listCredentials } = await import('../config/credential-service.ts')
  const [destination, account] = await Promise.all([
    bindingAddress({}),
    bindingAddress({ account: true }),
  ])
  return typedCredentialPathsForSpaces(
    destination.destinationSpaceId,
    account.destinationSpaceId,
    listCredentials,
  )
}
