// concern: config-value-commands
/** Owns only the public config grammar and presentation. */

import { type Command, Option } from 'commander'
import { repeatable } from '../../../shared/cli-repeat-guard.ts'
import { CONFIG_TYPES, type ConfigType, parseConfigPath } from '../../../shared/config-store.ts'
import { CREDENTIAL_MODES } from '../../../shared/credential.ts'
import { runWithEnvironment } from '../config/secret-run.ts'
import {
  runtimeConfigProject,
  runtimeConfigStore,
  runtimeReachSpaceIds,
} from '../config-store/runtime.ts'
import type { ListedConfig } from '../config-store/service.ts'
import { collect, log } from './support.ts'

type BindingOptions = {
  project?: string
  space?: string
  account?: boolean
  shared?: boolean
  mode?: 'live' | 'test' | 'default'
  env?: 'local'
  reach?: string
}

function validateBinding(options: BindingOptions): void {
  if ([options.project, options.space, options.account].filter(Boolean).length > 1)
    throw new Error('--project, --space, and --account are mutually exclusive')
  if (options.reach !== undefined && !options.account) throw new Error('--reach requires --account')
}

function bindingOptions(command: Command): Command {
  return command
    .option('--project <name>', 'bind to a registered project')
    .option('--space <slug>', 'bind to a record space')
    .option('--account', 'bind to the caller account')
    .option('--shared', 'store in shared rather than personal scope')
    .option('--mode <mode>', CREDENTIAL_MODES.join(' or '), 'default')
    .option('--env <environment>', 'local', 'local')
    .option('--reach <spaces>', 'all or comma-separated space slugs')
}

function typeFrom(value: string): ConfigType {
  if (!CONFIG_TYPES.includes(value as ConfigType))
    throw new Error(`--type must be ${CONFIG_TYPES.join(', ')}`)
  return value as ConfigType
}

function assertTypeFitsPath(path: string, type: ConfigType): void {
  const last = parseConfigPath(path).at(-1)
  if (last !== type)
    throw new Error(`--type ${type} does not fit config path ${path}; its type segment is ${last}`)
}

function present(row: ListedConfig): Record<string, unknown> {
  return {
    path: row.path,
    variable: row.variable,
    type: row.type,
    scope: row.scope,
    projectId: row.projectId,
    mode: row.mode,
    environment: row.environment,
    ...(row.plainValue === undefined ? { hint: row.hint } : { value: row.plainValue }),
  }
}

type ConfigCommandPorts = {
  store: typeof runtimeConfigStore
  project: typeof runtimeConfigProject
  reach: typeof runtimeReachSpaceIds
  stdin(): Promise<string>
  stdinIsTTY(): boolean
  environment: Record<string, string | undefined>
  run: typeof runWithEnvironment
  present(value: string): void
}

const defaultPorts: ConfigCommandPorts = {
  store: runtimeConfigStore,
  project: runtimeConfigProject,
  reach: runtimeReachSpaceIds,
  stdin: () => Bun.stdin.text(),
  stdinIsTTY: () => process.stdin.isTTY === true,
  environment: process.env,
  run: runWithEnvironment,
  present: log,
}

async function deleteConfigValue(
  path: string,
  options: BindingOptions,
  ports: ConfigCommandPorts,
): Promise<void> {
  validateBinding(options)
  const project = await ports.project(options)
  const rows = await ports.store().listConfig(project, path)
  const matching = rows.filter(
    (item) =>
      item.ownerSpaceId === project.spaceId &&
      item.path === path &&
      item.scope === (options.shared ? 'space' : 'user') &&
      item.projectId === (options.account ? null : project.id) &&
      item.mode === (options.mode ?? 'default') &&
      item.environment === (options.env ?? 'local'),
  )
  if (!matching.length) throw new Error(`config ${path} was not found at the selected address`)
  if (matching.length > 1)
    throw new Error(
      `config ${path} matched more than one row at the selected address: ${matching
        .map((row) => `${row.id} (space ${row.ownerSpaceId})`)
        .join(', ')}`,
    )
  await ports.store().deleteConfig(matching[0]!)
}

export function registerConfigValueCommands(
  program: Command,
  ports: ConfigCommandPorts = defaultPorts,
): void {
  const config = program.command('config').description('manage typed configuration values')
  bindingOptions(config.command('set <path>'))
    .description('set a typed value from stdin or an environment variable')
    .requiredOption('--type <type>', CONFIG_TYPES.join(', '))
    .option('--from-env <variable>', 'read the value from this environment variable')
    .action(async (path: string, options: BindingOptions & { type: string; fromEnv?: string }) => {
      validateBinding(options)
      const type = typeFrom(options.type)
      assertTypeFitsPath(path, type)
      if (!options.fromEnv && ports.stdinIsTTY())
        throw new Error('config value must be provided on stdin')
      const value = options.fromEnv ? ports.environment[options.fromEnv] : await ports.stdin()
      if (value === undefined) throw new Error(`environment variable ${options.fromEnv} is not set`)
      const project = await ports.project(options)
      const row = await ports.store().setConfig({
        path,
        type,
        value,
        project,
        scope: options.shared ? 'shared' : 'personal',
        account: options.account,
        reachSpaceIds: options.reach ? await ports.reach(options.reach) : undefined,
        mode: options.mode,
        environment: options.env,
      })
      ports.present(JSON.stringify(present(row)))
    })

  config
    .command('get <path>')
    .option('--project <name>', 'resolve for a registered project')
    .description('get a value or secret hint')
    .action(async (path: string, options: { project?: string }) => {
      ports.present(
        JSON.stringify(present(await ports.store().getConfig(path, await ports.project(options)))),
      )
    })
  config
    .command('list')
    .option('--project <name>', 'resolve for a registered project')
    .option('--path <prefix>', 'limit paths by prefix')
    .description('list reachable values across all scopes')
    .action(async (options: { project?: string; path?: string }) => {
      const project = await ports.project(options)
      const rows = await ports.store().listConfig(project, options.path)
      if (!rows.length) {
        ports.present(
          `no config values found; searched project ${options.project ?? '(none)'}, space ${project.spaceId}, personal and shared scopes${options.path ? `, path prefix ${options.path}` : ''}`,
        )
        return
      }
      for (const row of rows) ports.present(JSON.stringify(present(row)))
    })
  bindingOptions(config.command('delete <path>'))
    .description('delete one typed value')
    .action((path: string, options: BindingOptions) => deleteConfigValue(path, options, ports))
  config
    .command('run [argv...]')
    .addOption(
      repeatable(
        new Option('--path <path>', 'inject one requested path').argParser(collect).default([]),
      ),
    )
    .option('--project <name>', 'inject every value bound to a project')
    .description('run a command with requested config values')
    .action(async (argv: string[], options: { path: string[]; project?: string }) => {
      if (Boolean(options.project) === Boolean(options.path.length))
        throw new Error('choose exactly one of --path or --project')
      if (!argv.length) throw new Error('config run requires -- <argv>')
      const project = await ports.project({ project: options.project })
      process.exitCode = await ports
        .store()
        .runWithConfig(options.project ? null : options.path, project, (values) =>
          ports.run(argv, { ...ports.environment, ...values }),
        )
    })
  config
    .command('check')
    .option('--project <name>', 'check values for a registered project')
    .description('check declared provider credentials')
    .action(async (options: { project?: string }) => {
      for (const result of await ports.store().checkConfig(await ports.project(options)))
        ports.present(JSON.stringify(result))
    })
}
