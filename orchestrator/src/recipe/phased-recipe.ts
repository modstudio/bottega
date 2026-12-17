// concern: phased recipe resolution
/** Resolves one validated version-2 declaration into the existing recipe shape. Must not read files, execute commands, or inspect the host. */

import type { RecipeInput } from './recipe-schema.ts'
import {
  inferRecipeStack,
  STACK_ADAPTERS,
  type RecipeStack,
  type StackAdapterInput,
} from './stack-adapters.ts'

type CommandArgument =
  | string
  | { value: string; omitWhenEmpty: string }
  | { expand: 'seed' }

export type PhasedCommand = { command: string; args: CommandArgument[]; cwd?: string }

export type PhasedRecipeInput = Omit<
  RecipeInput,
  'provision' | 'pre' | 'create' | 'refresh' | 'seeds' | 'serve' | 'destroy' | 'verifyDown'
> & {
  stack?: RecipeStack
  phases?: {
    prepare?: {
      install?: Array<{ path: string; lockfile: string; command: PhasedCommand }>
      databases?: Record<
        string,
        { schema: string[]; migrate: PhasedCommand; seed?: PhasedCommand }
      >
    }
    provision?: { steps: RecipeInput['create'] }
    start?: {
      services: Array<{
        name: string
        run: PhasedCommand
        ports?: string[]
        ready: { tcp: string } | { exec: PhasedCommand }
        readyTimeoutSeconds?: number
      }>
    }
    teardown?: { steps: RecipeInput['create'] }
  }
}

export type PhasedRecipeResolutionInput = StackAdapterInput & {
  inferredStack: RecipeStack | null
}

function renderCommand(command: PhasedCommand): string {
  const arguments_ = command.args.flatMap((argument) => {
    if (typeof argument === 'string') return [argument]
    if ('value' in argument) return [argument.value]
    return ['<seed>']
  })
  return [command.command, ...arguments_].join(' ')
}

/** Resolve a version-2 recipe after all filesystem and platform facts have been gathered. */
export function resolvePhasedRecipe(
  recipe: PhasedRecipeInput,
  input: PhasedRecipeResolutionInput,
): RecipeInput {
  const stack = recipe.stack ?? input.inferredStack ?? inferRecipeStack(input)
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
        install: renderCommand(entry.command),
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
  } as RecipeInput
}
