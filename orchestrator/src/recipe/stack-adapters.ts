// concern: phased recipe stack defaults
/** Pure stack inference and adapter defaults. Must not read files, execute commands, or inspect the host. */

import type { ProvisionEntry } from '../worktree/worktree-provision.ts'

export type RecipeStack = 'bun' | 'php-docker'

export type StackFileFacts = {
  bunLock: boolean
  bunLockb: boolean
  composerLock: boolean
  packageLock: boolean
  composeFile: string | null
}

export type StackAdapterInput = StackFileFacts & { platform: NodeJS.Platform }

/** Infer only the two lifecycle stacks whose complete adapters are declared. */
export function inferRecipeStack(facts: StackFileFacts): RecipeStack | null {
  if (facts.bunLock || facts.bunLockb) return 'bun'
  if (facts.composerLock && facts.composeFile) return 'php-docker'
  return null
}

/** Select Bun's non-hardlink materialization backend without consulting the host. */
export function bunLinkBackend(platform: NodeJS.Platform): 'clonefile' | 'copyfile' {
  return platform === 'darwin' ? 'clonefile' : 'copyfile'
}

type StackAdapter = (input: StackAdapterInput) => {
  provision: ProvisionEntry[]
  compose?: { files: string[] }
}

export const STACK_ADAPTERS: Record<RecipeStack, StackAdapter> = {
  bun: (input) => {
    const backend = bunLinkBackend(input.platform)
    return {
      provision: [
        {
          path: 'node_modules',
          method: 'install',
          lockfile: 'bun.lock',
          install: `bun install --frozen-lockfile --backend ${backend}`,
          backend,
          recipePhase: 'prepare',
        },
      ],
    }
  },
  'php-docker': (input) => ({
    provision: [
      {
        path: 'vendor',
        method: 'install',
        lockfile: 'composer.lock',
        install: 'composer install --no-interaction --prefer-dist',
        recipePhase: 'prepare',
      },
      ...(input.packageLock
        ? [
            {
              path: 'node_modules',
              method: 'install' as const,
              lockfile: 'package-lock.json',
              install: 'npm ci',
              recipePhase: 'prepare' as const,
            },
          ]
        : []),
    ],
    ...(input.composeFile ? { compose: { files: [input.composeFile] } } : {}),
  }),
}
