// concern: settings-cli
/** Owns only the `bottega machine settings` grammar and presentation. */
import { type Command, Option } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { repeatable } from '../../../shared/cli-repeat-guard.ts'
import { refusal } from '../../../shared/refusal.ts'
import { RefusalError } from '../refusal-error.ts'
import { collect, log, optionFlags } from './support.ts'

const collectedOption = (flags: string, description: string) =>
  repeatable(new Option(flags, description).argParser(collect).default([]))

function registerSettingsSources(settings: Command): void {
  settings
    .command('subagents')
    .description('allow or block Claude subagents for the signed-in user')
    .argument('[choice]')
    .action(async (choice?: string) => {
      const { settingsSubagentsCommand } = await import('../settings/settings-subagents.ts')
      const result = await settingsSubagentsCommand(choice)
      log(`subagent blocking: ${result.blocking} (source: ${result.source})`)
    })
  settings
    .command('apply')
    .description('apply managed settings and canon to installed harnesses')
    .option('--check', 'report machine settings drift without writing files')
    .action(async (options) => {
      const { printMachineSettingsApplyResults } = await import(
        '../settings/settings-machine-apply.ts'
      )
      const { applyCurrentMachineSettings } = await import(
        '../settings/settings-machine-apply-runtime.ts'
      )
      const check = Boolean(options.check)
      const results = await applyCurrentMachineSettings({ check })
      printMachineSettingsApplyResults(results, log)
      if (results.some((result) => result.outcome === 'refused' || (check && result.changed))) {
        process.exitCode = 1
      }
    })
  settings
    .command('import')
    .description('import a settings file into the document store')
    .option('--user', 'target the signed-in user settings')
    .option('--project <name>', 'registered project whose settings are imported')
    .option('--dry-run', 'report the import without writing a document')
    .action(async (options) => {
      await (await import('../settings/settings-commands.ts')).settingsImportCommand(
        optionFlags(options),
        {
          log,
          cwd: process.cwd,
          exitCode: (code: number) => {
            process.exitCode = code
          },
        },
      )
    })
  settings
    .command('adopt')
    .description('adopt local permission rules into canonical settings')
    .option('--user', 'target the signed-in user settings')
    .option('--project <name>', 'registered project whose rules are adopted')
    .option('--all', 'adopt every local permission rule')
    .argument('[rules...]')
    .action(async (rules: string[], options) => {
      await (await import('../settings/settings-apply-commands.ts')).settingsAdoptCommand(
        optionFlags(options),
        rules,
        {
          log,
          cwd: process.cwd,
          exitCode: (code: number) => {
            process.exitCode = code
          },
        },
      )
    })
  registerAutoMode(settings)
}

function registerAutoMode(settings: Command): void {
  const autoMode = settings.command('auto-mode').description('manage canonical auto-mode rules')
  for (const operation of ['add', 'remove'] as const) {
    autoMode
      .command(operation)
      .description(`${operation} a canonical auto-mode rule`)
      .option('--user', 'target the signed-in user settings')
      .option('--project <name>', 'registered project whose rule is edited')
      .requiredOption('--list <name>', 'auto-mode list containing the rule')
      .requiredOption('--rule <rule>', 'auto-mode rule to edit')
      .option('--expect <revision>', 'document revision required before editing')
      .option('--reason <text>', 'reason recorded for the settings revision')
      .option('--json', 'write the auto-mode result as JSON')
      .action(async (options) => {
        const result = await (
          await import('../settings/settings-commands.ts')
        ).settingsAutoModeCommand(optionFlags(options), operation)
        if (options.json) log(JSON.stringify(result))
        else log(result.message ?? `updated autoMode.${options.list} at ${result.revision}`)
      })
  }
}

function registerEnvironment(settings: Command): void {
  const env = settings.command('env').description('manage settings environment values')
  env
    .command('set')
    .description('set a plain canonical user settings environment value')
    .argument('<name>')
    .argument('<value>')
    .action(async (name: string, value: string) => {
      const result = await (
        await import('../settings/settings-env-commands.ts')
      ).settingsEnvCommand('set', name, value)
      log(result.message)
      log(
        `settings environment values take effect at the next session start (or after \`${PLATFORM_SLUG} machine settings apply\`)`,
      )
    })
  env
    .command('unset')
    .description('unset a plain canonical user settings environment value')
    .argument('<name>')
    .action(async (name: string) => {
      const result = await (
        await import('../settings/settings-env-commands.ts')
      ).settingsEnvCommand('unset', name)
      log(result.message)
      log(
        `settings environment values take effect at the next session start (or after \`${PLATFORM_SLUG} machine settings apply\`)`,
      )
    })
  env
    .command('import')
    .description('move user settings environment values into the secrets file')
    .option('--user', 'target the user settings file')
    .option('--project <name>', 'project target, which environment import refuses')
    .option('--dry-run', 'report the import without writing files or settings')
    .action(async (options) => {
      await (await import('../settings/settings-apply-commands.ts')).settingsEnvImportCommand(
        optionFlags(options),
        {
          log,
          cwd: process.cwd,
          exitCode: (code: number) => {
            process.exitCode = code
          },
        },
      )
    })
}

function registerRestore(settings: Command): void {
  settings
    .command('restore')
    .description('restore user settings from a rendered backup')
    .option('--user', 'target the user settings file')
    .option('--project <name>', 'project target, which restore refuses')
    .option('--force', 'restore despite later settings writes')
    .argument('<backup>')
    .action(async (backup: string, options) => {
      ;(await import('../settings/settings-apply-commands.ts')).settingsRestoreCommand(
        optionFlags(options),
        backup,
        {
          log,
          cwd: process.cwd,
          exitCode: (code: number) => {
            process.exitCode = code
          },
        },
      )
    })
}

function registerRender(settings: Command): void {
  settings
    .command('render')
    .description('compare or write canonical settings to a settings file')
    .option('--check', 'report drift without writing the settings file')
    .option('--write', 'write canonical settings to the settings file')
    .option('--yes', 'confirm writing the settings file')
    .option('--user', 'target the user settings file')
    .option('--project <name>', 'registered project whose settings are rendered')
    .option('--json', 'write the settings drift report as JSON')
    .addOption(
      collectedOption('--drop-env <key>', 'environment key deliberately removed during rendering'),
    )
    .action(async (options) => {
      const flags = optionFlags(options)
      if (flags.has('check') === flags.has('write')) {
        throw new RefusalError(
          refusal(
            'settings.render-operation-required',
            'refusing settings render: pass --check or --write',
            {
              kind: 'edit',
              text: 'choose one render operation: pass exactly one of --check or --write',
            },
          ),
        )
      }
      const presentation = {
        log,
        cwd: process.cwd,
        exitCode: (code: number) => {
          process.exitCode = code
        },
      }
      if (flags.has('write'))
        await (await import('../settings/settings-apply-commands.ts')).settingsRenderWriteCommand(
          flags,
          presentation,
        )
      else
        await (await import('../settings/settings-commands.ts')).settingsRenderCheckCommand(
          flags,
          presentation,
        )
    })
}

function registerPermissionList(permission: Command): void {
  permission
    .command('list')
    .description('list machine permission overlays')
    .option('--machine', 'list the machine permission overlay')
    .option('--json', 'write the permission overlay as JSON')
    .action(async (options) => {
      if (!options.machine) {
        throw new RefusalError(
          refusal(
            'settings.permission-list-hosted',
            'refusing hosted permission listing: only the machine overlay can be listed',
            {
              kind: 'edit',
              text: `run ${PLATFORM_SLUG} machine settings permission list --machine`,
            },
          ),
        )
      }
      for (const line of (
        await import('../settings/settings-machine-permissions.ts')
      ).listMachineSettingsPermissions(Boolean(options.json)))
        log(line)
    })
}

export function register(program: Command): void {
  const settings = program.command('settings').description('manage canonical Claude settings')
  registerSettingsSources(settings)
  const permission = settings.command('permission').description('manage canonical permission rules')
  registerPermissionList(permission)
  for (const operation of ['add', 'remove'] as const) {
    permission
      .command(operation)
      .description(`${operation} a canonical or machine permission rule`)
      .option('--user', 'target the signed-in user settings')
      .option('--project <name>', 'registered project whose rule is edited')
      .option('--machine', 'edit the machine permission overlay')
      .requiredOption('--list <name>', 'permission list containing the rule')
      .requiredOption('--rule <rule>', 'permission rule to edit')
      .option('--expect <revision>', 'document revision required before editing')
      .option('--reason <text>', 'reason recorded for the settings revision')
      .option('--json', 'write the permission result as JSON')
      .action(async (options) => {
        const flags = optionFlags(options)
        if (
          flags.has('machine') &&
          (flags.has('user') ||
            flags.flag('project') ||
            flags.flag('expect') ||
            flags.flag('reason'))
        )
          throw new RefusalError(
            refusal(
              'settings.machine-permission-flags-conflict',
              'refusing machine permission edit: --machine cannot be combined with --user, --project, --expect, or --reason',
              {
                kind: 'edit',
                text: 'drop --user, --project, --expect and --reason from the command, or drop --machine to edit a hosted settings row',
              },
            ),
          )
        if (flags.has('machine')) {
          const result = (
            await import('../settings/settings-machine-permissions.ts')
          ).editMachineSettingsPermission({
            operation,
            list: flags.flag('list'),
            rule: flags.flag('rule'),
          })
          if (options.json) log(JSON.stringify(result))
          else {
            log(result.message)
            log(
              `machine permissions take effect at the next session start (or after \`${PLATFORM_SLUG} machine settings apply\`)`,
            )
          }
          return
        }
        const result = await (
          await import('../settings/settings-commands.ts')
        ).settingsPermissionCommand(flags, operation)
        if (options.json) log(JSON.stringify(result))
        else log(result.message ?? `updated permissions.${options.list} at ${result.revision}`)
      })
  }
  for (const operation of ['drop', 'undrop'] as const) {
    permission
      .command(operation)
      .description(
        operation === 'drop'
          ? 'suppress a machine permission rule'
          : 'stop suppressing a machine permission rule',
      )
      .requiredOption('--list <name>', 'permission list containing the rule')
      .requiredOption('--rule <rule>', 'permission rule to edit')
      .option('--json', 'write the permission result as JSON')
      .action(async (options) => {
        const flags = optionFlags(options)
        const result = (
          await import('../settings/settings-machine-permissions.ts')
        ).editMachineSettingsPermission({
          operation,
          list: flags.flag('list'),
          rule: flags.flag('rule'),
        })
        if (options.json) log(JSON.stringify(result))
        else {
          log(result.message)
          log(
            `machine permissions take effect at the next session start (or after \`${PLATFORM_SLUG} machine settings apply\`)`,
          )
        }
      })
  }
  registerRestore(settings)
  registerEnvironment(settings)
  registerRender(settings)
}
