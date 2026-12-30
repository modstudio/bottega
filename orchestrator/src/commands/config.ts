// concern: config-commands
/** Owns only the `bottega machine config` grammar and presentation. */
import type { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { requestedSpace } from '../../../shared/command-space.ts'
import { credentialMachineTrustCommands } from '../../../shared/credential-machine-trust.ts'
import { addCommandSpaceHelp } from '../cli/command-space-help.ts'
import { machineCommandSpace, machineCredentialSpace } from '../config/machine-command-space.ts'
import { registerMachineJoinCommands } from './machine-join-commands.ts'
import { log } from './support.ts'

function registerMachineCommands(config: Command): void {
  const machine = config.command('machine').description('manage machine encryption identity')
  registerMachineJoinCommands(machine)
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
      const client = hostedConfigClient()
      const requested = requestedSpace()
      const selected = requested ? await machineCredentialSpace(client, requested) : undefined
      const credentials = await client.listMachineCredentials(
        selected && { destinationSpaceId: selected.spaceId },
      )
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
      const verb = 'machine config machine init'
      const selected = await machineCommandSpace(verb, client, requestedSpace())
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
    .option('--label <label>', 'label stored for this machine identity')
    .action(async (options) => {
      const [{ hostedConfigClient }, { machineRegister }] = await Promise.all([
        import('../config/hosted-config-call-outcome.ts'),
        import('../config/machine-identity.ts'),
      ])
      const client = hostedConfigClient()
      const verb = 'machine config machine register'
      const selected = await machineCommandSpace(verb, client, requestedSpace())
      for (const line of await machineRegister(selected, options.label, client)) log(line)
    })
}

function registerMachineTrustCommands(machine: Command): void {
  machine
    .command('trust <keyId> <publicKey>')
    .description('trust a machine public key for sealed configuration')
    .option('--label <label>', 'label stored for the trusted machine')
    .option('--yes', 'trust the machine without interactive confirmation')
    .action(async (keyId, publicKey, options) => {
      const [{ createInterface }, { hostedConfigClient }, { machineTrust }, { machineTrustLines }] =
        await Promise.all([
          import('node:readline/promises'),
          import('../config/hosted-config-call-outcome.ts'),
          import('../config/machine-identity.ts'),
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
      const verb = 'machine config machine trust'
      const selected = await machineCommandSpace(verb, client, requestedSpace())
      const { added, warnings } = await machineTrust(keyId, publicKey, label, selected, client)
      for (const warning of warnings) console.error(warning)
      for (const line of machineTrustLines(added, keyId)) log(line)
    })
  machine
    .command('revoke <keyId>')
    .description('revoke a trusted machine and reseal configuration')
    .action(async (keyId) => {
      const { machineRevoke } = await import('../config/machine-identity.ts')
      const result = await machineRevoke(keyId, undefined, requestedSpace())
      for (const line of result.warnings ?? []) console.error(line)
      if (!result.credentialDeleted) console.error(`no machine credential was found for ${keyId}`)
      log(
        `revoked ${keyId}; re-sealed ${result.resealed.length} row(s)${result.resealed.length ? `: ${result.resealed.join(', ')}` : ''}`,
      )
    })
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
    .option('--machine', 'read the value from machine.toml only')
    .option('--json', 'write the configuration row as JSON')
    .action(() => retiredConfigValue('get', `${PLATFORM_SLUG} config get <key>`))
  config
    .command('set [key] [value]', { hidden: true })
    .description(`retired; use ${PLATFORM_SLUG} config set <key> <value>`)
    .option('--machine', 'write the value in machine configuration')
    .option('--expect <rowVersion>', 'row version required before writing')
    .option('--json', 'write the resulting configuration row as JSON')
    .action(() => retiredConfigValue('set', `${PLATFORM_SLUG} config set <key> <value>`))
  config
    .command('list', { hidden: true })
    .description(`retired; use ${PLATFORM_SLUG} config list`)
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
    .option('--machine', 'delete the value from machine configuration')
    .option('--expect <rowVersion>', 'row version required before deleting')
    .action(() => retiredConfigValue('delete', `${PLATFORM_SLUG} config delete <key>`))
  addCommandSpaceHelp(config, 'machine config')
}

function retiredConfigValue(verb: string, remedy: string): never {
  throw new Error(`${PLATFORM_SLUG} machine config ${verb} is retired; use ${remedy}`)
}
