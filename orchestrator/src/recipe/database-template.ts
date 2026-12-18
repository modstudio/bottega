// concern: database template lifecycle adapter
/** Builds and records schema-hash templates while callers hold the project lock. */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { resolveStateRoot } from '../../../shared/state-directory.ts'
import { withWorktreeCreateLock } from '../project/project-lock.ts'
import { readConnectionValue } from './database-connection.ts'
import { runDatabaseClient } from './database-provision.ts'
import { type DatabaseAllocation, outputHasExactDatabase } from './database-provision-plan.ts'
import {
  databaseTemplatePlan,
  type TemplateManifest,
  templateStatePaths,
} from './database-template-plan.ts'
import type { TrackedRecipe } from './recipe-schema.ts'
import { runStep, type StepContext, type StepResult } from './recipe-step.ts'
import { databaseUrlSecrets, writeTrackedEnvFiles } from './tracked-env-files.ts'

function commandFailure(name: string, detail: string): StepResult {
  return {
    name,
    phase: 'run',
    status: 'failed',
    exitCode: null,
    argv: null,
    detail,
    durationMs: 0,
    recipePhase: 'prepare',
  }
}

function readManifest(path: string): TemplateManifest | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as TemplateManifest
  } catch {
    return null
  }
}

function writeManifest(path: string, manifest: TemplateManifest): void {
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 })
  renameSync(temporary, path)
}

type PrepareTemplateInput = {
  recipe: TrackedRecipe
  project: string
  projectRoot: string
  treeRoot: string
  vars: Record<string, string>
}
type Allocation = DatabaseAllocation
type Declaration = NonNullable<TrackedRecipe['prepareDatabases']>[string]
type PrepareTemplateDependencies = {
  stateRoot?: string
  now?: () => Date
  runClient?: typeof runDatabaseClient
  runRecipeStep?: typeof runStep
}

function buildTemplate(input: {
  parent: PrepareTemplateInput
  key: string
  declaration: Declaration
  allocation: Allocation & { provision: NonNullable<Allocation['provision']> }
  allocations: Record<string, Allocation>
  plan: ReturnType<typeof databaseTemplatePlan>
  paths: ReturnType<typeof templateStatePaths>
  execute: (
    command: ReturnType<typeof databaseTemplatePlan>['create'],
  ) => ReturnType<typeof runDatabaseClient>
  dependencies: PrepareTemplateDependencies
}): StepResult | null {
  const { parent, key, declaration, allocation, allocations, plan, paths, execute, dependencies } =
    input
  execute(plan.drop)
  if (execute(plan.create).exitCode !== 0)
    return commandFailure(
      `database template ${key}`,
      'template database create failed; verify the declared client and admin connection',
    )
  const templateVars = { ...parent.vars, [`db.${key}`]: plan.name }
  const names = Object.fromEntries(
    Object.keys(allocations).map((name) => [
      name,
      name === key ? plan.name : parent.vars[`db.${name}`]!,
    ]),
  )
  const urls = databaseUrlSecrets(
    parent.recipe,
    names,
    parent.projectRoot,
    templateVars.label ?? '',
  )
  if (!urls.ok) return urls.result
  const envFailure = writeTrackedEnvFiles(
    parent.recipe,
    { treeRoot: parent.treeRoot, vars: templateVars },
    parent.projectRoot,
    urls.secrets,
  )
  if (envFailure) return envFailure
  const commands = [
    ['migrate', declaration.migrate],
    ...(declaration.seed ? [['seed', declaration.seed] as const] : []),
  ] as const
  for (const [name, command] of commands) {
    const result = (dependencies.runRecipeStep ?? runStep)(
      { name: `database template ${key} ${name}`, run: command, recipePhase: 'prepare' },
      { treeRoot: parent.treeRoot, vars: templateVars } as StepContext,
    )
    if (result.status !== 'ok') return result
  }
  if (plan.seal && execute(plan.seal).exitCode !== 0)
    return commandFailure(`database template ${key}`, 'template database seal failed')
  if (plan.dump) {
    const dumped = execute(plan.dump)
    if (dumped.exitCode !== 0)
      return commandFailure(`database template ${key}`, 'template database dump failed')
    writeFileSync(paths.dump, dumped.stdout, { mode: 0o600 })
  }
  writeManifest(paths.manifest, {
    hash: declaration.schemaHash,
    project: parent.project,
    databaseKey: key,
    engine: allocation.engine as 'postgres' | 'mariadb',
    builtAt: (dependencies.now?.() ?? new Date()).toISOString(),
  })
  return null
}

function prepareOneTemplate(input: {
  parent: PrepareTemplateInput
  key: string
  declaration: Declaration
  allocations: Record<string, Allocation>
  dependencies: PrepareTemplateDependencies
}): { allocation?: Allocation; dump?: string; failure: StepResult | null } {
  const { parent, key, declaration, allocations, dependencies } = input
  const allocation = allocations[key]
  if (!allocation?.provision || !['postgres', 'mariadb'].includes(allocation.engine))
    return {
      failure: commandFailure(
        `database template ${key}`,
        'prepared templates require a provisioned postgres or mariadb allocation',
      ),
    }
  const engine = allocation.engine as 'postgres' | 'mariadb'
  const paths = templateStatePaths(
    dependencies.stateRoot ?? resolveStateRoot(process.env),
    parent.project,
    key,
    declaration.schemaHash,
  )
  mkdirSync(paths.directory, { recursive: true, mode: 0o700 })
  const plan = databaseTemplatePlan({
    engine,
    project: parent.project,
    databaseKey: key,
    hash: declaration.schemaHash,
    dumpPath: paths.dump,
  })
  const connection = readConnectionValue(parent.projectRoot, {
    ...allocation.provision.connection,
    file: allocation.provision.connection.file ?? '.env',
  })
  if (!connection.ok)
    return { failure: commandFailure(`database template ${key}`, connection.detail) }
  const execute = (command: typeof plan.create) =>
    (dependencies.runClient ?? runDatabaseClient)({
      command,
      engine,
      connectionValue: connection.value,
      exec: allocation.provision!.exec,
      cwd: parent.treeRoot,
    })
  const inspected = execute(plan.inspect)
  const reusable =
    inspected.exitCode === 0 &&
    outputHasExactDatabase(new TextDecoder().decode(inspected.stdout), plan.name) &&
    readManifest(paths.manifest)?.hash === declaration.schemaHash &&
    (engine === 'postgres' || existsSync(paths.dump))
  const failure = reusable
    ? null
    : buildTemplate({
        parent,
        key,
        declaration,
        allocation: { ...allocation, provision: allocation.provision },
        allocations,
        plan,
        paths,
        execute,
        dependencies,
      })
  return {
    failure,
    allocation: {
      ...allocation,
      provision: { ...allocation.provision, from: plan.name },
      ...(engine === 'mariadb' ? { templateDumpPath: paths.dump } : {}),
    },
    ...(engine === 'mariadb' ? { dump: paths.dump } : {}),
  }
}

export function prepareDatabaseTemplates(
  input: PrepareTemplateInput,
  dependencies: PrepareTemplateDependencies = {},
): {
  recipe: TrackedRecipe
  hashes: Record<string, string>
  failure: StepResult | null
} {
  const declarations = input.recipe.prepareDatabases ?? {}
  if (!Object.keys(declarations).length) return { recipe: input.recipe, hashes: {}, failure: null }
  return withWorktreeCreateLock(input.projectRoot, () => {
    const allocations = { ...input.recipe.allocate?.databases }
    const hashes: Record<string, string> = {}
    for (const [key, declaration] of Object.entries(declarations)) {
      const prepared = prepareOneTemplate({
        parent: input,
        key,
        declaration,
        allocations,
        dependencies,
      })
      if (prepared.failure) return { recipe: input.recipe, hashes, failure: prepared.failure }
      hashes[key] = declaration.schemaHash
      allocations[key] = prepared.allocation!
    }
    return {
      recipe: {
        ...input.recipe,
        allocate: { ...input.recipe.allocate, databases: allocations },
      },
      hashes,
      failure: null,
    }
  })
}
