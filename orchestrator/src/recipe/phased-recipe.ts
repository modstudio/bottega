// concern: phased recipe resolution
/** Resolves one validated version-2 declaration into the existing recipe shape. Must not read files, execute commands, or inspect the host. */

import type { RecipeStack } from '../repository-stack.ts'
import type { ProvisionEntry } from '../worktree/worktree-provision.ts'
import { STACK_ADAPTERS, type StackAdapterInput } from './stack-adapters.ts'

type CommandArgument = string | { value: string; omitWhenEmpty: string } | { expand: 'seed' }

type PhasedCommand = { command: string; args: CommandArgument[]; cwd?: string }
type PhasedStep = {
  name: string
  run: PhasedCommand
  undo?: PhasedCommand
  verify?: PhasedCommand
  exec?: unknown
}

export type PhasedRecipeInput = {
  [key: string]: unknown
  stack?: RecipeStack
  compose?: { files: string[]; envFile?: string; wait?: boolean }
  allocate?: { ports?: string[]; databases?: Record<string, unknown> }
  phases?: {
    prepare?: {
      install?: Array<{
        path: string
        lockfile: string
        command: { command: string; args: string[] }
      }>
      databases?: Record<string, { schema: string[]; migrate: PhasedCommand; seed?: PhasedCommand }>
    }
    provision?: { steps: PhasedStep[] }
    start?: {
      services: Array<{
        name: string
        run: PhasedCommand
        ports?: string[]
        ready: { tcp: string } | { exec: PhasedCommand }
        readyTimeoutSeconds?: number
      }>
    }
    teardown?: { steps: PhasedStep[] }
  }
}

export type PhasedRecipeResolutionInput = StackAdapterInput & {
  inferredStack: RecipeStack | null
}

type ResolvedStep = PhasedStep & {
  recipePhase: 'provision' | 'teardown'
}
export type ResolvedPhasedRecipe = Record<string, unknown> & {
  provision: ProvisionEntry[]
  create: ResolvedStep[]
  destroy?: ResolvedStep[]
}

function renderInstallCommand(command: { command: string; args: string[] }): string {
  return [command.command, ...command.args].join(' ')
}

/** Resolve a version-2 recipe after all filesystem and platform facts have been gathered. */
export function resolvePhasedRecipe(
  recipe: PhasedRecipeInput,
  input: PhasedRecipeResolutionInput,
): ResolvedPhasedRecipe {
  const stack = recipe.stack ?? input.inferredStack
  if (!stack) {
    throw new Error('version-2 recipe: no stack declared or inferred; set worktree.stack')
  }
  const adapter = STACK_ADAPTERS[stack](input)
  const declaredInstall = recipe.phases?.prepare?.install
  const provision = declaredInstall
    ? declaredInstall.map((entry) => ({
        path: entry.path,
        method: 'install' as const,
        lockfile: entry.lockfile,
        install: renderInstallCommand(entry.command),
        recipePhase: 'prepare' as const,
      }))
    : adapter.provision
  const { stack: _stack, phases, ...common } = recipe
  return {
    ...common,
    ...(recipe.compose === undefined && adapter.compose ? { compose: adapter.compose } : {}),
    provision,
    create: (phases?.provision?.steps ?? []).map((step) => ({
      ...step,
      recipePhase: 'provision' as const,
    })),
    ...(phases?.teardown
      ? {
          destroy: phases.teardown.steps.map((step) => ({
            ...step,
            recipePhase: 'teardown' as const,
          })),
        }
      : {}),
  }
}

export type PhasedRecipeValidationIssue = { path: PropertyKey[]; message: string }

const VERSION_1_COMMAND_KEYS = [
  'pre',
  'create',
  'refresh',
  'seeds',
  'serve',
  'destroy',
  'verifyDown',
  'provision',
] as const

function commandKeyIssues(recipe: PhasedRecipeInput): PhasedRecipeValidationIssue[] {
  return VERSION_1_COMMAND_KEYS.filter((key) => recipe[key] !== undefined).map((key) => ({
    path: [key],
    message: `version-2 recipe: ${key} is not allowed beside phases; declare it in a phase`,
  }))
}

function databaseIssues(recipe: PhasedRecipeInput): PhasedRecipeValidationIssue[] {
  const allocated = new Set(Object.keys(recipe.allocate?.databases ?? {}))
  return Object.keys(recipe.phases?.prepare?.databases ?? {})
    .filter((key) => !allocated.has(key))
    .map((key) => ({
      path: ['phases', 'prepare', 'databases', key],
      message: `prepare database ${JSON.stringify(key)} must name an allocate.databases key`,
    }))
}

function stepIssues(recipe: PhasedRecipeInput): PhasedRecipeValidationIssue[] {
  const provision = (recipe.phases?.provision?.steps ?? []).flatMap((step, index) =>
    step.undo
      ? []
      : [
          {
            path: ['phases', 'provision', 'steps', index, 'undo'],
            message: 'provision phase steps must declare undo',
          },
        ],
  )
  const teardown = (recipe.phases?.teardown?.steps ?? []).flatMap((step, index) =>
    step.undo
      ? [
          {
            path: ['phases', 'teardown', 'steps', index, 'undo'],
            message: 'teardown phase steps may not declare undo',
          },
        ]
      : [],
  )
  return [...provision, ...teardown]
}

function serviceIssues(recipe: PhasedRecipeInput): PhasedRecipeValidationIssue[] {
  const ports = new Set(recipe.allocate?.ports ?? [])
  const names = new Set<string>()
  const issues: PhasedRecipeValidationIssue[] = []
  for (const [index, service] of (recipe.phases?.start?.services ?? []).entries()) {
    if (names.has(service.name)) {
      issues.push({
        path: ['phases', 'start', 'services', index, 'name'],
        message: `start service name must be unique: ${JSON.stringify(service.name)}`,
      })
    }
    names.add(service.name)
    for (const port of service.ports ?? []) {
      if (!ports.has(port)) {
        issues.push({
          path: ['phases', 'start', 'services', index, 'ports'],
          message: `start service port ${JSON.stringify(port)} must name an allocate.ports entry`,
        })
      }
    }
    if ('tcp' in service.ready && !ports.has(service.ready.tcp)) {
      issues.push({
        path: ['phases', 'start', 'services', index, 'ready', 'tcp'],
        message: `start readiness port ${JSON.stringify(service.ready.tcp)} must name an allocate.ports entry`,
      })
    }
  }
  return issues
}

/** Validate cross-field phase ownership after structural parsing. */
export function phasedRecipeValidationIssues(
  recipe: PhasedRecipeInput,
): PhasedRecipeValidationIssue[] {
  return [
    ...commandKeyIssues(recipe),
    ...databaseIssues(recipe),
    ...stepIssues(recipe),
    ...serviceIssues(recipe),
  ]
}
