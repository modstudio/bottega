// concern: built-in database lifecycle adapter
/** Reads one declared connection at use time and executes pure database plans without exposing secrets. */
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { changeTreeDatabaseToken } from '../lifecycle/change-tree-child-name.ts'
import {
  ADMIN_APPLICATION_NAME,
  parseConnectionUrl,
  readConnectionValue,
} from './database-connection.ts'
import {
  type DatabaseAllocation,
  type DatabaseCommand,
  type DatabaseCommandPlan,
  databaseCommandPlan,
  outputHasExactDatabase,
  provisionedDatabases,
} from './database-provision-plan.ts'
import { creationPlan } from './recipe-lifecycle.ts'
import type { TrackedRecipe } from './recipe-schema.ts'
import { type ExecContext, executionArgv, type StepResult } from './recipe-step.ts'

export type DatabaseProcessOutput = {
  exitCode: number | null
  stdout: Uint8Array
  stderr: string
  timedOut?: boolean
}
export type DatabaseSpawn = (
  argv: string[],
  cwd: string,
  options: { env: Record<string, string>; stdin?: Uint8Array; timeoutMs?: number },
) => DatabaseProcessOutput

const defaultSpawn: DatabaseSpawn = (argv, cwd, options) => {
  const result = Bun.spawnSync(argv, {
    cwd,
    env: { ...process.env, ...options.env },
    stdin: options.stdin,
    stdout: 'pipe',
    stderr: 'pipe',
    ...(options.timeoutMs === undefined
      ? {}
      : { timeout: options.timeoutMs, killSignal: 'SIGKILL' as const }),
  })
  return {
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr.toString(),
    timedOut: options.timeoutMs !== undefined && result.signalCode === 'SIGKILL',
  }
}

type Connection = {
  environment: Record<string, string>
  arguments: string[]
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function clientConnection(engine: DatabaseCommandPlan['engine'], value: string): Connection {
  const url = parseConnectionUrl(value)
  if (engine === 'postgres') {
    if (!['postgres:', 'postgresql:'].includes(url.protocol))
      throw new Error('connection URL must use postgres or postgresql')
    return {
      environment: {
        PGHOST: url.hostname,
        PGPORT: url.port || '5432',
        PGUSER: decode(url.username),
        PGPASSWORD: decode(url.password),
        PGAPPNAME: ADMIN_APPLICATION_NAME,
        ...(url.searchParams.get('sslmode') ? { PGSSLMODE: url.searchParams.get('sslmode')! } : {}),
      },
      arguments: [],
    }
  }
  if (!['mysql:', 'mariadb:'].includes(url.protocol))
    throw new Error('connection URL must use mysql or mariadb')
  return {
    environment: { MYSQL_PWD: decode(url.password) },
    arguments: [
      `--host=${url.hostname}`,
      `--port=${url.port || '3306'}`,
      `--user=${decode(url.username)}`,
    ],
  }
}

function result(
  name: string,
  phase: StepResult['phase'],
  status: StepResult['status'],
  detail = '',
): StepResult {
  return {
    name: `database ${name}`,
    phase,
    status,
    exitCode: status === 'ok' ? 0 : null,
    argv: null,
    detail,
    durationMs: 0,
  }
}

function invocation(
  command: DatabaseCommand,
  exec: ExecContext,
  connection: Connection | null,
): { argv: string[]; environment: Record<string, string> } {
  const environment = connection?.environment ?? {}
  const argv = connection
    ? [command.argv[0]!, ...connection.arguments, ...command.argv.slice(1)]
    : command.argv
  return {
    argv: executionArgv(argv, exec, Object.keys(environment)),
    environment,
  }
}

function runCommand(
  command: DatabaseCommand,
  exec: ExecContext,
  connection: Connection | null,
  cwd: string,
  spawn: DatabaseSpawn,
  dump?: Uint8Array,
  timeoutMs?: number,
): DatabaseProcessOutput {
  const call = invocation(command, exec, connection)
  try {
    return spawn(call.argv, cwd, {
      env: call.environment,
      stdin: command.input ? dump : undefined,
      ...(command.inputPath ? { stdin: readFileSync(command.inputPath) } : {}),
      timeoutMs,
    })
  } catch {
    return {
      exitCode: null,
      stdout: new Uint8Array(),
      stderr: command.inputPath ? `template dump ${command.inputPath} could not be read` : '',
      timedOut: false,
    }
  }
}

/** Run an administrative database command through the lifecycle's connection and exec adapter. */
export function runDatabaseClient(
  input: {
    command: DatabaseCommand
    engine: Exclude<DatabaseCommandPlan['engine'], 'sqlite'>
    connectionValue: string
    exec: ExecContext
    cwd: string
    timeoutMs?: number
  },
  spawn: DatabaseSpawn = defaultSpawn,
): DatabaseProcessOutput {
  const connection = clientConnection(input.engine, input.connectionValue)
  if (input.timeoutMs !== undefined) {
    const connectTimeoutSeconds = String(Math.max(1, Math.ceil(input.timeoutMs / 1_000)))
    if (input.engine === 'postgres')
      connection.environment.PGCONNECT_TIMEOUT = connectTimeoutSeconds
    else connection.arguments.push(`--connect-timeout=${connectTimeoutSeconds}`)
  }
  return runCommand(
    input.command,
    input.exec,
    connection,
    input.cwd,
    spawn,
    undefined,
    input.timeoutMs,
  )
}

function inspectExists(
  plan: DatabaseCommandPlan,
  exec: ExecContext,
  connection: Connection | null,
  cwd: string,
  spawn: DatabaseSpawn,
): boolean | null {
  const inspected = runCommand(plan.inspect!, exec, connection, cwd, spawn)
  if (plan.engine === 'sqlite') {
    if (inspected.exitCode === 0) return true
    return inspected.exitCode === 1 ? false : null
  }
  return inspected.exitCode === 0
    ? outputHasExactDatabase(new TextDecoder().decode(inspected.stdout), plan.name)
    : null
}

type ProvisionContext = {
  projectRoot: string
  treeRoot: string
  commandRoot?: string
  allocations: Record<string, string>
}
export type DatabaseOwnership = Record<string, boolean>
type Allocation = DatabaseAllocation

function isBeneath(root: string, path: string): boolean {
  const offset = relative(root, path)
  return offset === '' || (!offset.startsWith(`..${sep}`) && offset !== '..' && !isAbsolute(offset))
}

function confinedPath(root: string, path: string): string | null {
  let canonicalRoot: string
  try {
    canonicalRoot = realpathSync(root)
  } catch {
    return `${root} could not be resolved; restore the declared root and retry`
  }
  const confined = resolve(canonicalRoot, relative(root, path))
  if (!isBeneath(canonicalRoot, confined))
    return `${path} is outside ${canonicalRoot}; choose a path inside the declared root`
  let current = canonicalRoot
  const components = relative(canonicalRoot, confined).split(sep).filter(Boolean)
  for (const [index, component] of components.entries()) {
    current = resolve(current, component)
    let state: ReturnType<typeof lstatSync>
    try {
      state = lstatSync(current)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      return `${current} could not be inspected; repair that path and retry`
    }
    if (state.isSymbolicLink()) return `${current} is a symbolic link; replace it and retry`
    if (index < components.length - 1 && !state.isDirectory())
      return `${current} is not a directory; replace it and retry`
  }
  return null
}

function sqlitePathProblem(plan: DatabaseCommandPlan, context: ProvisionContext): string | null {
  if (plan.engine !== 'sqlite') return null
  const source = plan.create[0]!.argv.at(-2)!
  const target = plan.create[0]!.argv.at(-1)!
  return confinedPath(context.projectRoot, source) ?? confinedPath(context.treeRoot, target)
}

function rootIsMissing(root: string): boolean {
  try {
    lstatSync(root)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

function preparedPlan(
  key: string,
  allocation: Allocation,
  context: ProvisionContext,
): { plan: DatabaseCommandPlan; connection: Connection | null } | StepResult {
  const provision = allocation.provision!
  let plan: DatabaseCommandPlan
  try {
    plan = databaseCommandPlan({
      engine: allocation.engine as DatabaseCommandPlan['engine'],
      name: context.allocations[key]!,
      from: provision.from,
      reuse: provision.reuse ?? false,
      projectRoot: context.projectRoot,
      treeRoot: context.treeRoot,
      dumpPath: allocation.templateDumpPath,
    })
  } catch (error) {
    return result(key, 'run', 'refused', String((error as Error)?.message ?? error))
  }
  if (plan.engine === 'sqlite') return { plan, connection: null }
  const connectionDeclaration = {
    key: provision.connection.key,
    file: provision.connection.file ?? '.env',
  }
  const resolved = readConnectionValue(context.projectRoot, connectionDeclaration)
  if (!resolved.ok) return result(key, 'run', 'refused', resolved.detail)
  try {
    return { plan, connection: clientConnection(plan.engine, resolved.value) }
  } catch (error) {
    return result(
      key,
      'run',
      'refused',
      `database connection key ${connectionDeclaration.key} in ${connectionDeclaration.file} is unusable: ${String((error as Error)?.message ?? error)}`,
    )
  }
}

type CreateOutcome = { step: StepResult; owned: boolean }

function createFailureDetail(
  command: DatabaseCommand,
  executed: DatabaseProcessOutput,
  plan: DatabaseCommandPlan,
): string {
  if (command.inputPath && executed.stderr.startsWith('template dump '))
    return `${executed.stderr}; rerun \`${PLATFORM_SLUG} machine sweep\``
  if (
    plan.engine === 'postgres' &&
    /being accessed by other users|source database .* is being accessed/i.test(executed.stderr)
  )
    return `postgres template ${plan.from} has other connections; disconnect them and retry worktree creation`
  return 'database create client failed; verify the declared client and admin connection'
}

function inventoryChangeTreeDatabase(input: {
  key: string
  engine: 'postgres' | 'mysql' | 'mariadb'
  connection: { key: string; file?: string }
  exec: ExecContext | undefined
  projectRoot: string
  spawn: DatabaseSpawn
}): { names: string[]; error: string | null } {
  const resolved = readConnectionValue(input.projectRoot, {
    key: input.connection.key,
    file: input.connection.file ?? '.env',
  })
  if (!resolved.ok) return { names: [], error: `database ${input.key}: ${resolved.detail}` }
  let connection: Connection
  try {
    connection = clientConnection(input.engine, resolved.value)
  } catch (error) {
    return {
      names: [],
      error: `database ${input.key}: ${String((error as Error)?.message ?? error)}`,
    }
  }
  const command: DatabaseCommand =
    input.engine === 'postgres'
      ? {
          argv: [
            'psql',
            '--no-psqlrc',
            '--set=ON_ERROR_STOP=1',
            '--dbname=postgres',
            '--tuples-only',
            '--no-align',
            '--command',
            "SELECT datname FROM pg_database WHERE datname LIKE 't\\_%' ESCAPE '\\' ORDER BY datname LIMIT 1000",
          ],
        }
      : {
          argv: [
            input.engine === 'mysql' ? 'mysql' : 'mariadb',
            '--batch',
            '--skip-column-names',
            "--execute=SELECT SCHEMA_NAME FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME LIKE 't\\_%' ORDER BY SCHEMA_NAME LIMIT 1000",
          ],
        }
  const output = runCommand(
    command,
    input.exec,
    connection,
    input.projectRoot,
    input.spawn,
    undefined,
    10_000,
  )
  if (output.exitCode !== 0)
    return { names: [], error: `database ${input.key}: inventory command failed` }
  const names = new TextDecoder()
    .decode(output.stdout)
    .split(/\r?\n/)
    .map((name) => name.trim())
    .filter((name) => changeTreeDatabaseToken(name) !== null)
  return { names, error: null }
}

/** Bounded orphan inventory for switched projects; connection values never leave this adapter. */
export function listChangeTreeDatabases(
  recipe: TrackedRecipe,
  projectRoot: string,
  spawn: DatabaseSpawn = defaultSpawn,
): { names: string[]; errors: string[] } {
  const names = new Set<string>()
  const errors: string[] = []
  const seen = new Set<string>()
  for (const [key, allocation] of provisionedDatabases(recipe)) {
    if (allocation.engine === 'sqlite' || allocation.engine === 'other') continue
    const provision = allocation.provision!
    const declaration = provision.connection
    const identity = `${allocation.engine}:${declaration.file ?? '.env'}:${declaration.key}`
    if (seen.has(identity)) continue
    seen.add(identity)
    const listed = inventoryChangeTreeDatabase({
      key,
      engine: allocation.engine,
      connection: declaration,
      exec: provision.exec,
      projectRoot,
      spawn,
    })
    for (const name of listed.names) names.add(name)
    if (listed.error) errors.push(listed.error)
  }
  return { names: [...names].sort(), errors }
}

function inspectedCreateOutcome(
  key: string,
  plan: DatabaseCommandPlan,
  exists: boolean | null,
): CreateOutcome | null {
  if (exists === null)
    return {
      step: result(
        key,
        'verify',
        'failed',
        'database existence could not be checked; verify the declared client and admin connection',
      ),
      owned: false,
    }
  if (!exists) return null
  return {
    step: plan.reuse
      ? result(key, 'run', 'ok')
      : result(
          key,
          'run',
          'refused',
          `database ${plan.name} already exists; set provision.reuse true to keep it or remove it`,
        ),
    owned: false,
  }
}

function runCreatePlan(input: {
  key: string
  plan: DatabaseCommandPlan
  context: ProvisionContext
  exec: ExecContext
  connection: Connection | null
  cwd: string
  spawn: DatabaseSpawn
}): CreateOutcome {
  let dump: Uint8Array | undefined
  let owned = false
  for (const [index, command] of input.plan.create.entries()) {
    const mutationProblem = sqlitePathProblem(input.plan, input.context)
    if (mutationProblem)
      return { step: result(input.key, 'run', 'refused', mutationProblem), owned }
    const executed = runCommand(command, input.exec, input.connection, input.cwd, input.spawn, dump)
    if (executed.exitCode !== 0) {
      return {
        step: result(
          input.key,
          'run',
          'failed',
          createFailureDetail(command, executed, input.plan),
        ),
        owned,
      }
    }
    if (index === 0) owned = true
    if (command.output === 'dump') dump = executed.stdout
  }
  return { step: result(input.key, 'run', 'ok'), owned }
}

export function createDatabase(
  key: string,
  allocation: Allocation,
  context: ProvisionContext,
  spawn: DatabaseSpawn = defaultSpawn,
  recordOwnership: (owned: boolean) => void = () => {},
): CreateOutcome {
  const prepared = preparedPlan(key, allocation, context)
  if ('status' in prepared) return { step: prepared, owned: false }
  const { plan, connection } = prepared
  const exec = allocation.provision!.exec
  const cwd = context.commandRoot ?? context.treeRoot
  const inspectProblem = sqlitePathProblem(plan, context)
  if (inspectProblem)
    return { step: result(key, 'verify', 'refused', inspectProblem), owned: false }
  const inspected = inspectedCreateOutcome(
    key,
    plan,
    inspectExists(plan, exec, connection, cwd, spawn),
  )
  if (inspected) return inspected
  recordOwnership(true)
  return runCreatePlan({ key, plan, context, exec, connection, cwd, spawn })
}

export function dropAndVerifyDatabase(
  key: string,
  allocation: Allocation,
  context: ProvisionContext,
  spawn: DatabaseSpawn = defaultSpawn,
): StepResult {
  const prepared = preparedPlan(key, allocation, context)
  if ('status' in prepared) return { ...prepared, phase: 'undo' }
  const { plan, connection } = prepared
  const exec = allocation.provision!.exec
  const cwd = context.commandRoot ?? context.treeRoot
  if (plan.engine === 'sqlite' && rootIsMissing(context.treeRoot))
    return result(
      key,
      'verify',
      'ok',
      `tree ${context.treeRoot} is gone, so its SQLite database is gone`,
    )
  const dropProblem = sqlitePathProblem(plan, context)
  if (dropProblem) return result(key, 'undo', 'refused', dropProblem)
  const dropped = runCommand(plan.drop, exec, connection, cwd, spawn)
  if (dropped.exitCode !== 0)
    return result(
      key,
      'undo',
      'failed',
      'database drop client failed; verify the declared client and admin connection',
    )
  const verifyProblem = sqlitePathProblem(plan, context)
  if (verifyProblem) return result(key, 'verify', 'refused', verifyProblem)
  const exists = inspectExists(plan, exec, connection, cwd, spawn)
  if (exists === null)
    return result(
      key,
      'verify',
      'failed',
      'database removal could not be verified; verify the declared client and admin connection',
    )
  return exists
    ? result(
        key,
        'verify',
        'failed',
        `database ${plan.name} still exists after drop; remove it and retry teardown`,
      )
    : result(key, 'verify', 'ok')
}

export function createProvisionedDatabases(
  recipe: TrackedRecipe,
  context: ProvisionContext,
  spawn?: DatabaseSpawn,
  recordOwnership?: (key: string, owned: boolean) => void,
): {
  failure: StepResult | null
  compensation: StepResult[]
  ownership: DatabaseOwnership
} {
  const declarations = new Map(provisionedDatabases(recipe))
  const entries = creationPlan(recipe).flatMap((phase) => {
    const allocation = phase.kind === 'database' ? declarations.get(phase.name) : undefined
    return allocation ? ([[phase.name, allocation]] as [string, Allocation][]) : []
  })
  const ownedEntries: [string, Allocation][] = []
  const ownership: DatabaseOwnership = {}
  for (const [key, allocation] of entries) {
    const outcome = createDatabase(key, allocation, context, spawn, (owned) =>
      recordOwnership?.(key, owned),
    )
    ownership[key] = outcome.owned
    if (outcome.owned) ownedEntries.push([key, allocation])
    if (outcome.step.status !== 'ok') {
      return {
        failure: outcome.step,
        compensation: ownedEntries
          .reverse()
          .map(([undoKey, undo]) => dropAndVerifyDatabase(undoKey, undo, context, spawn)),
        ownership,
      }
    }
  }
  return { failure: null, compensation: [], ownership }
}

export function dropProvisionedDatabases(
  recipe: TrackedRecipe,
  context: ProvisionContext,
  ownership?: DatabaseOwnership,
  {
    spawn,
    verifyUnownedAbsent = false,
  }: { spawn?: DatabaseSpawn; verifyUnownedAbsent?: boolean } = {},
): StepResult[] {
  return provisionedDatabases(recipe)
    .reverse()
    .map(([key, allocation]) => {
      if (ownership?.[key]) return dropAndVerifyDatabase(key, allocation, context, spawn)
      const name = context.allocations[key] ?? key
      if (verifyUnownedAbsent) return verifyUnownedDatabaseAbsent(key, allocation, context, spawn)
      return result(
        key,
        'undo',
        'ok',
        Object.hasOwn(ownership ?? {}, key)
          ? `database ${name} was not created by this lifecycle and was kept`
          : `database ${name} has no recorded ownership and was kept`,
      )
    })
}

function verifyUnownedDatabaseAbsent(
  key: string,
  allocation: Allocation,
  context: ProvisionContext,
  spawn: DatabaseSpawn = defaultSpawn,
): StepResult {
  const name = context.allocations[key] ?? key
  const prepared = preparedPlan(key, allocation, context)
  if (!('status' in prepared)) {
    const { plan, connection } = prepared
    const cwd = context.commandRoot ?? context.treeRoot
    if (plan.engine === 'sqlite' && rootIsMissing(context.treeRoot))
      return result(key, 'verify', 'ok', `database ${name} is absent`)
    if (
      !sqlitePathProblem(plan, context) &&
      inspectExists(plan, allocation.provision!.exec, connection, cwd, spawn) === false
    )
      return result(key, 'verify', 'ok', `database ${name} is absent`)
  }
  return result(
    key,
    'undo',
    'refused',
    `database ${name} has no recorded ownership and could not be proved absent; verify it and retry teardown`,
  )
}
