// concern: phased recipe stack defaults
/** Pure stack inference and adapter defaults. Must not read files, execute commands, or inspect the host. */

import type { RecipeStack, StackFileFacts } from '../repository-stack.ts'
import type { ProvisionEntry } from '../worktree/worktree-provision.ts'
import { composerContainerArgv } from './composer-container.ts'

export type StackAdapterInput = StackFileFacts & {
  platform: NodeJS.Platform
  phpLine: string | null
  uid: number
  gid: number
  composerCacheDir: string
}

/** Select Bun's non-hardlink materialization backend without consulting the host. */
export function bunLinkBackend(platform: NodeJS.Platform): 'clonefile' | 'copyfile' {
  return platform === 'darwin' ? 'clonefile' : 'copyfile'
}

type StackAdapter = (input: StackAdapterInput) => {
  provision: ProvisionEntry[]
  compose?: { files: string[] }
  create?: Array<{
    name: string
    run: { command: string; args: string[] }
    recipePhase: 'provision'
  }>
}

export const STACK_ADAPTERS: Record<RecipeStack, StackAdapter> = {
  bun: (input) => {
    const backend = bunLinkBackend(input.platform)
    return {
      provision: [
        {
          path: 'node_modules',
          method: 'install',
          lockfile: input.bunLockb && !input.bunLock ? 'bun.lockb' : 'bun.lock',
          install: `bun install --frozen-lockfile --backend ${backend}`,
          backend,
          recipePhase: 'prepare',
        },
      ],
    }
  },
  'php-docker': (input) => {
    if (!input.phpLine) throw new Error('php-docker stack requires composer.json require.php')
    const container = (args: string[]) =>
      composerContainerArgv({
        line: input.phpLine!,
        dir: '{path}',
        uid: input.uid,
        gid: input.gid,
        cacheDir: input.composerCacheDir,
        args,
      })
    const [command, ...args] = container(['dump-autoload', '--no-scripts'])
    return {
      provision: [
        {
          path: 'vendor',
          method: 'install',
          lockfile: 'composer.lock',
          // The prepared cache runs this install in its own build directory; the text records what runs.
          install: container([
            'install',
            '--no-interaction',
            '--prefer-dist',
            '--no-scripts',
            '--no-autoloader',
          ]).join(' '),
          prepareCache: 'php-docker',
          recipePhase: 'prepare',
        },
        ...(input.packageLock
          ? [
              {
                path: 'node_modules',
                method: 'install' as const,
                lockfile: 'package-lock.json',
                install: 'npm ci',
                prepareCache: 'php-docker' as const,
                recipePhase: 'prepare' as const,
              },
            ]
          : []),
      ],
      create: [
        {
          name: 'composer autoload',
          run: { command: command!, args },
          recipePhase: 'provision',
        },
      ],
      ...(input.composeFile ? { compose: { files: [input.composeFile] } } : {}),
    }
  },
}
