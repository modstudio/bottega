// concern: config-commands
/** Owns only the `bottega machine config` grammar and presentation. */
import type { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { ConfigClient } from '../../../shared/config-client.ts'
import { credentialMachineTrustCommands } from '../../../shared/credential-machine-trust.ts'
import { parseRecordSpaceMemberships } from '../../../shared/record-space-membership.ts'
import { resolveRecordSpaceOwnerDestination } from '../../../shared/record-space-owner-destination.ts'
import { registerMachineJoinCommands } from './machine-join-commands.ts'
import { log } from './support.ts'

function registerMachineCommands(config: Command): void {
  const machine = config.command('machine').description('manage machine encryption identity')
  registerMachineJoinCommands(machine, selectedMachineSpace)
  registerMachineIdentityCommands(machine)
  registerMachineTrustCommands(machine)
}

const retireUnusedDefaultLocalProjectAfterBind = async () =>
  (
    await import('../project/default-local-project-retirement.ts')
  ).attemptDefaultLocalProjectRetirement({ log })

function registerMachineIdentityCommands(machine: Command): void {
  machine
    .command('credentials')
    .description("list the active space's machine credentials")
    .option('--json', 'write the credentials array as JSON')
    .action(async (options) => {
      const { hostedConfigClient } = await import('../config/hosted-config-call-outcome.ts')
      const credentials = await hostedConfigClient().listMachineCredentials()
      if (options.json) {
        log(JSON.stringify(credentials))
        return
      }
      if (credentials.length === 0) {
        process.stderr.write('no machine credentials\n')
        return
      }
      for (const credential of credentials)
        log(
          [
            credential.name,
            credential.start ?? '',
            credential.createdAt,
            credential.lastRequest ?? 'never',
          ].join('\t'),
        )
    })
  machine
    .command('init')
    .description('create this machine encryption identity')
    .option('--space <slug>', 'initialize for this record space')
    .option('--label <label>', 'label stored for this machine identity')
    .option('--short-name <name>', 'short machine name')
    .option('--display-name <name>', 'display machine name')
    .action(async (options) => {
      const [services, { hostedConfigClient }, { requestedMachineNames }, adoption] =
        await Promise.all([
          import('../config/machine-identity.ts'),
          import('../config/hosted-config-call-outcome.ts'),
          import('./machine-name-options.ts'),
          import('../project/project-checkout-adoption.ts'),
        ])
      const client = hostedConfigClient()
      const selected = await selectedMachineSpace(
        'machine config machine init',
        options.space,
        client,
      )
      const keyId = await services.machineInit(
        selected.spaceId,
        options.label,
        client,
        process.env,
        await requestedMachineNames(options),
      )
      await retireUnusedDefaultLocalProjectAfterBind()
      log(keyId)
      log(services.homeSpaceConfirmation(selected.slug, selected.spaceId))
      await adoption.reportCheckedOutHostedProjects(
        { log },
        credentialMachineTrustCommands({ space: selected.slug }).init,
      )
    })
  machine
    .command('show')
    .description('show this machine public encryption identity')
    .action(async () => {
      const shown = await (await import('../config/machine-identity.ts')).machineShow()
      log(`${shown.keyId}\t${shown.publicKey}`)
    })
  machine
    .command('register')
    .description('register this machine encryption identity in a record space')
    .option('--space <slug>', 'register in this record space')
    .option('--label <label>', 'label stored for this machine identity')
    .action(async (options) => {
      const [{ hostedConfigClient }, { machineRegister }] = await Promise.all([
        import('../config/hosted-config-call-outcome.ts'),
        import('../config/machine-identity.ts'),
      ])
      const client = hostedConfigClient()
      const selected = await selectedMachineSpace(
        'machine config machine register',
        options.space,
        client,
      )
      for (const line of await machineRegister(selected, options.label, client)) log(line)
    })
}

function registerMachineTrustCommands(machine: Command): void {
  machine
    .command('trust <keyId> <publicKey>')
    .description('trust a machine public key for sealed configuration')
    .option('--space <slug>', 'trust in this record space')
    .option('--label <label>', 'label stored for the trusted machine')
    .option('--yes', 'trust the machine without interactive confirmation')
    .action(async (keyId, publicKey, options) => {
      const [{ createInterface }, { hostedConfigClient }, { machineTrustLines, trustMachine }] =
        await Promise.all([
          import('node:readline/promises'),
          import('../config/hosted-config-call-outcome.ts'),
          import('../config/machine-trust.ts'),
        ])
      const label = options.label ?? keyId
      if (!options.yes) {
        if (!process.stdin.isTTY)
          throw new Error('machine trust requires an interactive terminal or --yes')
        process.stderr.write(`Trust machine ${label} with key id ${keyId}\n`)
        const terminal = createInterface({ input: process.stdin, output: process.stderr })
        const answer = await terminal.question('Type the full key id to confirm: ')
        terminal.close()
        if (answer.trim() !== keyId)
          throw new Error('machine trust confirmation did not match the key id')
      }
      const client = hostedConfigClient()
      const selected = await selectedMachineSpace(
        'machine config machine trust',
        options.space,
        client,
      )
      const added = await trustMachine(keyId, publicKey, label, selected, client)
      for (const line of machineTrustLines(added, keyId)) log(line)
    })
  machine
    .command('revoke <keyId>')
    .description('revoke a trusted machine and reseal configuration')
    .action(async (keyId) => {
      const result = await (await import('../config/machine-identity.ts')).machineRevoke(keyId)
      if (!result.credentialDeleted) console.error(`no machine credential was found for ${keyId}`)
      log(
        `revoked ${keyId}; re-sealed ${result.resealed.length} row(s)${result.resealed.length ? `: ${result.resealed.join(', ')}` : ''}`,
      )
    })
}

async function selectedMachineSpace(
  verb: string,
  requested: string | undefined,
  client: ConfigClient,
): Promise<{ spaceId: string; slug: string }> {
  const destination = await resolveRecordSpaceOwnerDestination(
    verb,
    { space: requested },
    [],
    async () => parseRecordSpaceMemberships((await client.whoami()).memberships),
  )
  return destination
}

export function register(program: Command, commandName = 'config'): void {
  const config = program
    .command(commandName)
    .description(
      `manage machine identity; configuration values are managed by ${PLATFORM_SLUG} config`,
    )
  registerMachineCommands(config)
  config
    .command('get [key]', { hidden: true })
    .description(`retired; use ${PLATFORM_SLUG} config get <key>`)
    .option('--space [slug]', 'read the value from the active or named space scope')
    .option('--machine', 'read the value from machine.toml only')
    .option('--json', 'write the configuration row as JSON')
    .action(() => retiredConfigValue('get', `${PLATFORM_SLUG} config get <key>`))
  config
    .command('set [key] [value]', { hidden: true })
    .description(`retired; use ${PLATFORM_SLUG} config set <key> <value>`)
    .option('--space <slug>', 'write the value in this record space')
    .option('--machine', 'write the value in machine configuration')
    .option('--expect <rowVersion>', 'row version required before writing')
    .option('--json', 'write the resulting configuration row as JSON')
    .action(() => retiredConfigValue('set', `${PLATFORM_SLUG} config set <key> <value>`))
  config
    .command('list', { hidden: true })
    .description(`retired; use ${PLATFORM_SLUG} config list`)
    .option('--space [slug]', 'list values from the active or named space')
    .option('--machine', 'list machine configuration values')
    .option('--json', 'write the configuration rows as JSON')
    .action((options) =>
      retiredConfigValue(
        'list',
        `${PLATFORM_SLUG} config list${options.machine ? ' --machine' : ''}`,
      ),
    )
  config
    .command('delete [key]', { hidden: true })
    .description(`retired; use ${PLATFORM_SLUG} config delete <key>`)
    .option('--space <slug>', 'delete the value from this record space')
    .option('--machine', 'delete the value from machine configuration')
    .option('--expect <rowVersion>', 'row version required before deleting')
    .action(() => retiredConfigValue('delete', `${PLATFORM_SLUG} config delete <key>`))
}

function retiredConfigValue(verb: string, remedy: string): never {
  throw new Error(`${PLATFORM_SLUG} machine config ${verb} is retired; use ${remedy}`)
}
