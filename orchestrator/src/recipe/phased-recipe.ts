// concern: phased recipe resolution
/** Resolves one validated version-2 declaration into the existing recipe shape. Must not read files, execute commands, or inspect the host. */

import { databaseTemplateName } from '../lifecycle/change-tree-child-name.ts'
import type { RecipeStack } from '../repository-stack.ts'
import { type SchemaFile, schemaHash } from './database-template-plan.ts'
import {
  type CommandArgument,
  type ConfigDocumentInput,
  isVersion2Recipe,
  normalizeRecipe,
  type PhasedCommand,
  type PhasedRecipeInput,
  type PhasedStep,
  type RecipePhase,
  type TrackedRecipe,
  type VERSION_1_COMMAND_KEYS,
} from './recipe-schema.ts'
import { STACK_ADAPTERS, type StackAdapterInput } from './stack-adapters.ts'

type Version1CommandKey = (typeof VERSION_1_COMMAND_KEYS)[number]

export type PhasedRecipeResolutionInput = StackAdapterInput & {
  inferredStack: RecipeStack | null
  schemaFiles?: (globs: readonly string[]) => readonly SchemaFile[]
  projectName?: string
}

function renderInstallCommand(command: PhasedCommand & { args: string[] }): string {
  const args: CommandArgument[] = command.args
  return [command.command, ...args].join(' ')
}

function withRecipePhase(
  step: PhasedStep,
  recipePhase: Extract<RecipePhase, 'provision' | 'teardown'>,
): PhasedStep & { recipePhase: Extract<RecipePhase, 'provision' | 'teardown'> } {
  return { ...step, recipePhase }
}

/** Resolve a version-2 recipe after all filesystem and platform facts have been gathered. */
export function resolvePhasedRecipe(
  recipe: PhasedRecipeInput,
  input: PhasedRecipeResolutionInput,
): TrackedRecipe {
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
  const { stack: _stack, phases, ...declaredCommon } = recipe
  const common: Omit<PhasedRecipeInput, 'stack' | 'phases' | Version1CommandKey> = declaredCommon
  const prepareDatabases = Object.fromEntries(
    Object.entries(phases?.prepare?.databases ?? {}).map(([key, database]) => {
      if (!input.schemaFiles)
        throw new Error(`database ${key} schema files were not gathered by the recipe loader`)
      const hash = schemaHash(input.schemaFiles(database.schema))
      if (input.projectName) databaseTemplateName(input.projectName, key, hash)
      return [
        key,
        {
          schemaHash: hash,
          migrate: database.migrate,
          ...(database.seed ? { seed: database.seed } : {}),
        },
      ]
    }),
  )
  const provisionUndos = [...(phases?.provision?.steps ?? [])].reverse().map((step) => ({
    name: step.name,
    run: step.undo!,
    ...(step.exec ? { exec: step.exec } : {}),
    recipePhase: 'provision' as const,
  }))
  return {
    ...common,
    ...(phases?.start?.services ? { services: phases.start.services } : {}),
    ...(recipe.compose === undefined && adapter.compose ? { compose: adapter.compose } : {}),
    provision,
    ...(Object.keys(prepareDatabases).length ? { prepareDatabases } : {}),
    create: [
      ...(adapter.create ?? []),
      ...(phases?.provision?.steps ?? []).map((step) => withRecipePhase(step, 'provision')),
    ],
    ...(phases?.teardown
      ? {
          destroy: [
            ...provisionUndos,
            ...phases.teardown.steps.map((step) => withRecipePhase(step, 'teardown')),
          ],
        }
      : {}),
  }
}

/** Resolve one edge-validated config document with caller-gathered repository facts. */
export function resolveConfigDocument(
  document: ConfigDocumentInput,
  facts: PhasedRecipeResolutionInput,
): { $schema?: string; worktree?: TrackedRecipe } {
  if (!document.worktree) return document.$schema ? { $schema: document.$schema } : {}
  return {
    ...document,
    worktree: isVersion2Recipe(document.worktree)
      ? normalizeRecipe(resolvePhasedRecipe(document.worktree, facts))
      : document.worktree,
  }
}
