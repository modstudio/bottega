// concern: config-value-commands
/** Owns only the public config grammar and presentation. */

import { type Command, Option } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { repeatable } from '../../../shared/cli-repeat-guard.ts'
import { requestedSpace } from '../../../shared/command-space.ts'
import {
  assertConfigTypeFitsPath,
  CONFIG_TYPES,
  type ConfigType,
  parseConfigPath,
} from '../../../shared/config-store.ts'
import { configSetRemedy } from '../../../shared/config-store-read.ts'
import { CREDENTIAL_MODES } from '../../../shared/credential.ts'
import { KEYSTORE_ENV } from '../../../shared/key-store-constants.ts'
import { listMachineEntries, listResolvedMachineEntries } from '../../../shared/machine-config.ts'
import { readRecordSessionToken } from '../../../shared/record-session.ts'
import { shellQuote } from '../../../shared/shell-quote.ts'
import { addCommandSpaceHelp } from '../cli/command-space-help.ts'
import { routeConfigName } from '../config/config-name-routing.ts'
import { resolveConfigSpaceDestination } from '../config/config-space-destination.ts'
import { hostedConfigClient } from '../config/hosted-config-call-outcome.ts'
import {
  deleteConfigEntry,
  getConfigEntry,
  listEntries,
  setConfigEntry,
} from '../config/machine-settings.ts'
import { RotationStoppedError } from '../config/rotation-finish.ts'
import { runWithEnvironment } from '../config/secret-run.ts'
import type { ConfigMigrationMapping } from '../config-store/migrate-decision.ts'
import { presentConfigValue } from '../config-store/presentation.ts'
import {
  runtimeAllConfigCheck,
  runtimeConfigMigration,
  runtimeConfigProject,
  runtimeConfigStore,
  runtimeReachSpaceIds,
} from '../config-store/runtime.ts'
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
  if (options.account && options.shared)
    throw new Error('--account and --shared are mutually exclusive')
  if (options.reach !== undefined && !options.account) throw new Error('--reach requires --account')
}

type AllConfigCheckCommandRow = Awaited<ReturnType<typeof runtimeAllConfigCheck>>['rows'][number]

export function configDeleteCommand(
  row: Pick<
    AllConfigCheckCommandRow,
    'path' | 'project' | 'space' | 'scope' | 'mode' | 'ownerPersonalSpace'
  >,
): string {
  const argv = [PLATFORM_SLUG, 'config', 'delete', row.path]
  if (row.project) argv.push('--project', row.project)
  else if (row.scope === 'user' && row.ownerPersonalSpace) argv.push('--account')
  else argv.push('--space', row.space)
  if (row.scope === 'space') argv.push('--shared')
  if (row.mode !== 'default') argv.push('--mode', row.mode)
  return argv.join(' ')
}

function presentAllConfigCheckRow(row: AllConfigCheckCommandRow) {
  const { ownerPersonalSpace: _, ...presented } = row
  return row.status === 'refused'
    ? { ...presented, deleteCommand: configDeleteCommand(row) }
    : presented
}

function bindingOptions(command: Command): Command {
  return command
    .option('--project <name>', 'bind to a registered project')
    .option('--account', 'bind to the caller account')
    .option('--shared', 'store in shared rather than personal scope')
    .option('--mode <mode>', CREDENTIAL_MODES.join(' or '), 'default')
    .option('--env <environment>', 'local', 'local')
    .option('--reach <spaces>', 'all or comma-separated space slugs')
}

function configSpaceOptions<T extends object>(options: T): T & { space?: string } {
  const space = requestedSpace()
  return space === undefined ? options : { ...options, space }
}

function typeFrom(value: string): ConfigType {
  if (!CONFIG_TYPES.includes(value as ConfigType))
    throw new Error(`--type must be ${CONFIG_TYPES.join(', ')}`)
  return value as ConfigType
}

type ConfigCommandPorts = {
  store: typeof runtimeConfigStore
  checkAll: typeof runtimeAllConfigCheck
  migration: typeof runtimeConfigMigration
  project: typeof runtimeConfigProject
  reach: typeof runtimeReachSpaceIds
  stdin(): Promise<string>
  stdinIsTTY(): boolean
  environment: Record<string, string | undefined>
  run: typeof runWithEnvironment
  present(value: string): void
  warn(value: string): void
  readFile(path: string): Promise<string>
  refuse(): void
  configClient: typeof hostedConfigClient
  deleteSetting: typeof deleteConfigEntry
  getSetting: typeof getConfigEntry
  listMachineSettings: typeof listResolvedMachineEntries
  listStoredMachineSettings: typeof listMachineEntries
  listSettings: typeof listEntries
  setSetting: typeof setConfigEntry
  hasRecordSession(): boolean
}

const defaultPorts: ConfigCommandPorts = {
  store: runtimeConfigStore,
  checkAll: runtimeAllConfigCheck,
  migration: runtimeConfigMigration,
  project: runtimeConfigProject,
  reach: runtimeReachSpaceIds,
  stdin: () => Bun.stdin.text(),
  stdinIsTTY: () => process.stdin.isTTY === true,
  environment: process.env,
  run: runWithEnvironment,
  present: log,
  warn: console.error,
  readFile: (path) => Bun.file(path).text(),
  refuse: () => {
    process.exitCode = 1
  },
  configClient: hostedConfigClient,
  deleteSetting: deleteConfigEntry,
  getSetting: getConfigEntry,
  listMachineSettings: listResolvedMachineEntries,
  listStoredMachineSettings: listMachineEntries,
  listSettings: listEntries,
  setSetting: setConfigEntry,
  hasRecordSession: () => readRecordSessionToken() !== null,
}

export function parseConfigMigrationMapping(source: string): ConfigMigrationMapping {
  let parsed: unknown
  try {
    parsed = JSON.parse(source)
  } catch (error) {
    throw new Error(
      `--mapping must contain valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new Error(
      '--mapping must be a JSON object from variable name to {"path":string,"type":string} or {"skip":true}',
    )
  const mapping: ConfigMigrationMapping = {}
  for (const [name, entry] of Object.entries(parsed)) {
    const keys =
      entry && typeof entry === 'object' && !Array.isArray(entry) ? Object.keys(entry) : []
    const targetEntry =
      keys.length === 2 &&
      keys.includes('path') &&
      keys.includes('type') &&
      typeof (entry as { path?: unknown }).path === 'string' &&
      typeof (entry as { type?: unknown }).type === 'string'
    const skipEntry =
      keys.length === 1 && keys[0] === 'skip' && (entry as { skip?: unknown }).skip === true
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || (!targetEntry && !skipEntry))
      throw new Error(
        `--mapping entry ${name} must be exactly {"path":string,"type":string} or {"skip":true}`,
      )
    mapping[name] = entry as ConfigMigrationMapping[string]
  }
  return mapping
}

function validateConfigPath(path: string): void {
  try {
    parseConfigPath(path)
  } catch (error) {
    const shape = error instanceof Error ? error.message : String(error)
    throw new Error(`config path ${path} is invalid: ${shape}`)
  }
}

async function deleteConfigValue(
  path: string,
  options: BindingOptions,
  ports: ConfigCommandPorts,
): Promise<void> {
  validateBinding(options)
  validateConfigPath(path)
  const project = await ports.project(options)
  await ports.store().deleteConfig({
    path,
    project,
    scope: options.shared ? 'shared' : 'personal',
    account: options.account,
    mode: options.mode,
    environment: options.env,
  })
}

function registerRunConfigCommand(config: Command, ports: ConfigCommandPorts): void {
  config
    .command('run [argv...]')
    .addOption(
      repeatable(
        new Option('--path <path>', 'inject one requested path').argParser(collect).default([]),
      ),
    )
    .option(
      '--project <name>',
      'resolve in a project; with --path inject those paths, otherwise every bound value',
    )
    .option('--mode <mode>', CREDENTIAL_MODES.join(' or '), 'default')
    .option('--env <environment>', 'local', 'local')
    .description('run with --path values, all --project values, or named paths in a project')
    .action(
      async (
        argv: string[],
        options: {
          path: string[]
          project?: string
          mode: 'live' | 'test' | 'default'
          env: 'local'
        },
      ) => {
        if (!options.project && !options.path.length)
          throw new Error('choose --path, --project, or both')
        if (!argv.length) throw new Error('config run requires -- <argv>')
        for (const path of options.path) validateConfigPath(path)
        const project = await ports.project(configSpaceOptions({ project: options.project }))
        process.exitCode = await ports
          .store()
          .runWithConfig(
            options.path.length ? options.path : null,
            project,
            { mode: options.mode, environment: options.env },
            ports.environment,
            (environment, skippedVariables) => {
              if (skippedVariables.length)
                ports.warn(`skipped config variables: ${skippedVariables.join(', ')}`)
              return ports.run(argv, environment)
            },
          )
      },
    )
}

function registerCheckConfigCommand(config: Command, ports: ConfigCommandPorts): void {
  config
    .command('check')
    .option(
      '--all',
      'check every reachable row across registered projects, modes, and environments',
    )
    .option('--project <name>', 'check values for a registered project')
    .option('--mode <mode>', CREDENTIAL_MODES.join(' or '), 'default')
    .option('--env <environment>', 'local', 'local')
    .description('check declared provider credentials; use --all before credential cleanup')
    .addHelpText(
      'after',
      `
When --all is used, omit --project, --mode, and --env; remove those selectors or omit --all.
Example: ${PLATFORM_SLUG} config check --all
`,
    )
    .action(
      async (
        parsed: {
          all?: boolean
          project?: string
          mode: 'live' | 'test' | 'default'
          env: 'local'
        },
        command: Command,
      ) => {
        const options = configSpaceOptions(parsed)
        if (options.all) {
          const modeSet = command.getOptionValueSource('mode') === 'cli'
          const envSet = command.getOptionValueSource('env') === 'cli'
          if (options.project || modeSet || envSet)
            throw new Error(
              '--all cannot be combined with --project, --mode, or --env; remove those selectors to check all rows, or omit --all to check one selection',
            )
          const report = options.space
            ? await ports.checkAll(options.space)
            : await ports.checkAll()
          for (const unreachable of report.unreachable) ports.present(JSON.stringify(unreachable))
          for (const result of report.rows)
            ports.present(JSON.stringify(presentAllConfigCheckRow(result)))
          const summary = report.rows.reduce(
            (counts, result) => {
              counts[result.status] += 1
              return counts
            },
            { ok: 0, refused: 0, unchecked: 0 },
          )
          ports.present(JSON.stringify({ status: 'summary', ...summary }))
          if (summary.refused || report.unreachable.length) ports.refuse()
          return
        }
        for (const result of await ports.store().checkConfig(await ports.project(options), {
          mode: options.mode,
          environment: options.env,
        }))
          ports.present(JSON.stringify(result))
      },
    )
}

function registerMigrateConfigCommand(config: Command, ports: ConfigCommandPorts): void {
  config
    .command('migrate')
    .requiredOption(
      '--mapping <file>',
      'JSON map to {"path":"provider/name/type","type":"token"} or {"skip":true}; skip leaves the row unmigrated and undeleted until the legacy table retires; skipped counts rows left in place and migrated covers rows moved',
    )
    .option('--dry-run', 'open and report every move without writing or deleting')
    .description('move legacy sealed values into typed configuration paths')
    .action(async (options: { mapping: string; dryRun?: boolean }) => {
      const mapping = parseConfigMigrationMapping(await ports.readFile(options.mapping))
      const space = requestedSpace()
      const migration = space
        ? ports.migration((await ports.project({ space })).destinationSpaceId)
        : ports.migration()
      const report = await migration.migrate(mapping, { dryRun: options.dryRun === true })
      for (const space of report.unreachableSpaces)
        ports.present(JSON.stringify({ status: 'not-reachable', ...space }))
      for (const item of report.items) ports.present(JSON.stringify(item))
      for (const name of report.unusedMappings)
        ports.present(JSON.stringify({ status: 'unused-mapping', name }))
      for (const refusal of report.refusals)
        ports.present(JSON.stringify({ status: 'refused', reason: refusal }))
      ports.present(
        JSON.stringify({
          status: report.refusals.length ? 'refused' : options.dryRun ? 'dry-run' : 'migrated',
          moved: report.moved,
          deleted: report.deleted,
          skipped: report.skipped,
        }),
      )
      if (report.refusals.length) ports.refuse()
    })
}

type SetConfigOptions = BindingOptions & {
  machine?: boolean
  type?: string
  fromEnv?: string
  expect?: string
  json?: boolean
}

function expectedRowVersion(value: string | undefined): number | null | undefined {
  if (value === undefined) return undefined
  if (value === 'null') return null
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 1)
    throw new Error('expected row version must be a positive integer or null')
  return parsed
}

function refuseValuePathCompatibilityOptions(options: { expect?: string; json?: boolean }): void {
  if (options.json) throw new Error('value paths have no JSON form; omit --json')
  if (options.expect !== undefined)
    throw new Error('value paths have no row-version form; omit --expect')
}

async function setSettingName(
  route: Extract<ReturnType<typeof routeConfigName>, { kind: 'setting' }>,
  value: string | undefined,
  options: SetConfigOptions,
  ports: ConfigCommandPorts,
): Promise<void> {
  if (value === undefined) throw new Error('a setting key requires a positional value')
  if (options.fromEnv) throw new Error('setting keys require a positional value, not --from-env')
  const client = route.home === 'machine' ? undefined : ports.configClient()
  const destination =
    route.home === 'space' && options.space
      ? await resolveConfigSpaceDestination(options.space, ports.project)
      : undefined
  const written = await ports.setSetting(
    route.key,
    value,
    route.home,
    expectedRowVersion(options.expect),
    client,
    ports.environment,
    () => client ?? ports.configClient(),
    { destination, spaceSlug: options.space },
  )
  ports.present(JSON.stringify(written.row))
  if ('shadowedBy' in written && written.shadowedBy)
    ports.warn(
      `warning: ${written.shadowedBy} overrides ${route.key} for this process; the stored value was written but is shadowed`,
    )
}

function retryConfigSave(path: string, type: ConfigType, options: SetConfigOptions) {
  const command = [configSetRemedy(path, type)]
  for (const [flag, value] of [
    ['space', options.space],
    ['project', options.project],
    ['reach', options.reach],
    ['mode', options.mode === 'default' ? undefined : options.mode],
    ['from-env', options.fromEnv],
  ]) {
    if (value) command.push(`--${flag}`, shellQuote(value))
  }
  if (options.account) command.push('--account')
  if (options.shared) command.push('--shared')
  return command.join(' ')
}

async function finishConfigSave(
  path: string,
  type: ConfigType,
  options: SetConfigOptions,
  finish: (retry: string) => Promise<string[]>,
  warn: ConfigCommandPorts['warn'],
) {
  const retry = retryConfigSave(path, type, options)
  const stdin = options.fromEnv ? '' : ' Give the value on stdin again.'
  try {
    for (const warning of await finish(retry)) {
      warn(warning.includes(retry) ? warning + stdin : warning)
    }
  } catch (error) {
    const detail =
      error instanceof RotationStoppedError
        ? error.message
        : `re-sealing stopped, run ${retry} again.`
    warn(`saved ${path}; ${detail.replace(/\s*[\r\n]+\s*/g, ' ')}${stdin}`)
  }
}

async function setValuePath(
  route: Extract<ReturnType<typeof routeConfigName>, { kind: 'value' }>,
  value: string | undefined,
  options: SetConfigOptions,
  ports: ConfigCommandPorts,
): Promise<void> {
  refuseValuePathCompatibilityOptions(options)
  if (value !== undefined)
    throw new Error('a positional value is accepted only for setting keys; value paths use stdin')
  if (!options.type) throw new Error('a value path requires --type')
  const type = typeFrom(options.type)
  assertConfigTypeFitsPath(route.path, type)
  if (!options.fromEnv && ports.stdinIsTTY())
    throw new Error('config value must be provided on stdin')
  const input = options.fromEnv ? ports.environment[options.fromEnv] : await ports.stdin()
  if (input === undefined) throw new Error(`environment variable ${options.fromEnv} is not set`)
  const project = await ports.project(options)
  const row = await ports.store().setConfig({
    path: route.path,
    type,
    value: input,
    project,
    scope: options.shared ? 'shared' : 'personal',
    account: options.account,
    reachSpaceIds: options.reach ? await ports.reach(options.reach) : undefined,
    mode: options.mode,
    environment: options.env,
  })
  ports.present(JSON.stringify(presentConfigValue(row)))
  if (row.finish) await finishConfigSave(route.path, type, options, row.finish, ports.warn)
}

function registerSetConfigCommand(config: Command, ports: ConfigCommandPorts): void {
  bindingOptions(config.command('set <name> [value]'))
    .description(
      'set a setting from its positional value, or a typed value from stdin. Setting machine.keystore copies and verifies credentials before switching.',
    )
    .addHelpText(
      'after',
      `\nUnset ${KEYSTORE_ENV} before changing machine.keystore. If macOS Keychain is unreadable, run security unlock-keychain in the same session and retry.`,
    )
    .option('--machine', 'write a setting in machine configuration')
    .option('--type <type>', CONFIG_TYPES.join(', '))
    .option('--from-env <variable>', 'read the value from this environment variable')
    .option('--expect <rowVersion>', 'row version required before writing a hosted setting')
    .option('--json', 'write the resulting setting row as JSON')
    .action(async (name: string, value: string | undefined, parsed: SetConfigOptions) => {
      const options = configSpaceOptions(parsed)
      validateBinding(options)
      const route = routeConfigName(name, {
        machine: options.machine,
        space: options.space !== undefined,
      })
      if (route.kind === 'setting') return setSettingName(route, value, options, ports)
      return setValuePath(route, value, options, ports)
    })
}

function registerGetConfigCommand(config: Command, ports: ConfigCommandPorts): void {
  config
    .command('get <name>')
    .option('--project <name>', 'resolve for a registered project')
    .option('--machine', 'read a setting from machine configuration')
    .option('--mode <mode>', CREDENTIAL_MODES.join(' or '), 'default')
    .option('--env <environment>', 'local', 'local')
    .option('--json', 'write the setting row as JSON')
    .description('get a setting, value, or secret hint')
    .action(
      async (
        name: string,
        parsed: {
          project?: string
          space?: string
          machine?: boolean
          mode: 'live' | 'test' | 'default'
          env: 'local'
          json?: boolean
        },
      ) => {
        const options = configSpaceOptions(parsed)
        const route = routeConfigName(name, {
          machine: options.machine,
          space: options.space !== undefined,
        })
        if (route.kind === 'setting') {
          const client = route.home === 'machine' ? undefined : ports.configClient()
          const destination =
            route.home === 'space' && typeof options.space === 'string'
              ? await resolveConfigSpaceDestination(options.space, ports.project, options.project)
              : {}
          ports.present(
            JSON.stringify(
              await ports.getSetting(
                route.key,
                route.home,
                client,
                ports.environment,
                () => client ?? ports.configClient(),
                destination,
              ),
            ),
          )
          return
        }
        refuseValuePathCompatibilityOptions(options)
        ports.present(
          JSON.stringify(
            presentConfigValue(
              await ports.store().getConfigMetadata(
                route.path,
                await ports.project({
                  project: options.project,
                  space: typeof options.space === 'string' ? options.space : undefined,
                }),
                {
                  mode: options.mode,
                  environment: options.env,
                },
              ),
            ),
          ),
        )
      },
    )
}

type ListConfigOptions = {
  project?: string
  path?: string
  space?: string
  machine?: boolean
  json?: boolean
}

async function presentJsonSettingList(
  options: ListConfigOptions,
  ports: ConfigCommandPorts,
): Promise<boolean> {
  if (!options.json) return false
  if (options.machine) {
    ports.present(JSON.stringify(ports.listStoredMachineSettings()))
    return true
  }
  const client = ports.configClient()
  const destination =
    typeof options.space === 'string'
      ? await resolveConfigSpaceDestination(options.space, ports.project, options.project)
      : {}
  ports.present(
    JSON.stringify(
      (await ports.listSettings(client, destination)).map((row) => ({
        ...row,
        source: row.scope,
      })),
    ),
  )
  return true
}

function validateListConfigOptions(options: ListConfigOptions): void {
  if (options.machine && options.space !== undefined)
    throw new Error('--machine and --space are mutually exclusive')
  if (options.path) refuseValuePathCompatibilityOptions(options)
}

function registerListConfigCommand(config: Command, ports: ConfigCommandPorts): void {
  config
    .command('list')
    .option('--project <name>', 'resolve for a registered project')
    .option('--path <prefix>', 'limit paths by prefix')
    .option('--machine', 'list machine settings only')
    .option('--json', 'write the setting rows as a JSON array')
    .description('list reachable settings and values across all scopes')
    .action(async (parsed: ListConfigOptions) => {
      const options = configSpaceOptions(parsed)
      validateListConfigOptions(options)
      if (!options.json)
        for (const row of ports.listMachineSettings()) ports.present(JSON.stringify(row))
      if (options.machine) {
        await presentJsonSettingList(options, ports)
        return
      }
      if (!ports.hasRecordSession()) {
        ports.present(`hosted values need sign-in: ${PLATFORM_SLUG} record sign-in`)
        return
      }
      if (await presentJsonSettingList(options, ports)) return
      const client = ports.configClient()
      const destination =
        typeof options.space === 'string'
          ? await resolveConfigSpaceDestination(options.space, ports.project, options.project)
          : {}
      for (const row of await ports.listSettings(client, destination))
        ports.present(JSON.stringify({ ...row, source: row.scope }))
      const project = await ports.project({
        project: options.project,
        space: typeof options.space === 'string' ? options.space : undefined,
      })
      const rows = await ports.store().listConfig(project, options.path)
      if (!rows.length) {
        ports.present(
          `no config values found; searched project ${options.project ?? '(none)'}, space ${project.spaceId}, personal and shared scopes${options.path ? `, path prefix ${options.path}` : ''}`,
        )
        return
      }
      for (const row of rows) ports.present(JSON.stringify(presentConfigValue(row)))
    })
}

function registerDeleteConfigCommand(config: Command, ports: ConfigCommandPorts): void {
  bindingOptions(config.command('delete <name>'))
    .option('--machine', 'delete a setting from machine configuration')
    .option('--expect <rowVersion>', 'row version required before deleting a hosted setting')
    .description(
      'delete one setting or typed value. Deleting machine.keystore copies and verifies credentials before selecting keychain.',
    )
    .action(
      async (name: string, parsed: BindingOptions & { machine?: boolean; expect?: string }) => {
        const options = configSpaceOptions(parsed)
        if (options.space && options.project) validateBinding(options)
        const route = routeConfigName(name, {
          machine: options.machine,
          space: options.space !== undefined,
        })
        if (route.kind === 'value') {
          refuseValuePathCompatibilityOptions(options)
          return deleteConfigValue(route.path, options, ports)
        }
        const expected = expectedRowVersion(options.expect)
        if (expected === null)
          throw new Error('delete expected row version must be a positive integer')
        const client = route.home === 'machine' ? undefined : ports.configClient()
        const destination =
          route.home === 'space' && options.space
            ? await resolveConfigSpaceDestination(options.space, ports.project)
            : undefined
        const deleted = await ports.deleteSetting(
          route.key,
          route.home,
          expected,
          client,
          ports.environment,
          () => client ?? ports.configClient(),
          destination,
        )
        if (deleted.message) ports.present(deleted.message)
      },
    )
}

export function registerConfigValueCommands(
  program: Command,
  ports: ConfigCommandPorts = defaultPorts,
): void {
  const config = program.command('config').description('manage configuration settings and values')
  registerSetConfigCommand(config, ports)
  registerGetConfigCommand(config, ports)
  registerListConfigCommand(config, ports)
  registerDeleteConfigCommand(config, ports)
  registerRunConfigCommand(config, ports)
  registerCheckConfigCommand(config, ports)
  registerMigrateConfigCommand(config, ports)
  addCommandSpaceHelp(config, 'config')
}
