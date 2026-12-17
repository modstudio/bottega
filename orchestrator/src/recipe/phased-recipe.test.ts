import { describe, expect, test } from 'bun:test'
import { type PhasedRecipeInput, resolvePhasedRecipe } from './phased-recipe.ts'

const facts = {
  platform: 'linux' as const,
  inferredStack: null,
  bunLock: false,
  bunLockb: false,
  composerLock: false,
  packageLock: false,
  composeFile: null,
}
const command = { command: 'true', args: [] }

describe('phased recipe resolution', () => {
  test('resolves a stack-only Bun recipe into existing provisioning steps', () => {
    expect(resolvePhasedRecipe({ stack: 'bun' }, facts)).toEqual({
      provision: [
        {
          path: 'node_modules',
          method: 'install',
          lockfile: 'bun.lock',
          install: 'bun install --frozen-lockfile --backend copyfile',
          backend: 'copyfile',
          recipePhase: 'prepare',
        },
      ],
      create: [],
    })
  })

  test('lets declarations override adapter installs and maps commands to their phases', () => {
    const recipe: PhasedRecipeInput = {
      stack: 'bun',
      phases: {
        prepare: {
          install: [{ path: 'deps', lockfile: 'deps.lock', command: { command: 'get', args: [] } }],
        },
        provision: {
          steps: [{ name: 'per-tree', run: command, undo: command }],
        },
        teardown: { steps: [{ name: 'outside', run: command }] },
      },
    }
    expect(resolvePhasedRecipe(recipe, facts)).toEqual({
      provision: [
        {
          path: 'deps',
          method: 'install',
          lockfile: 'deps.lock',
          install: 'get',
          recipePhase: 'prepare',
        },
      ],
      create: [{ name: 'per-tree', run: command, undo: command, recipePhase: 'provision' }],
      destroy: [{ name: 'outside', run: command, recipePhase: 'teardown' }],
    })
  })

  test('uses an explicit stack ahead of inference and refuses absent inference', () => {
    expect(
      resolvePhasedRecipe(
        { stack: 'bun' },
        { ...facts, inferredStack: 'php-docker', composerLock: true, composeFile: 'compose.yaml' },
      ).provision?.[0]?.path,
    ).toBe('node_modules')
    expect(() => resolvePhasedRecipe({ phases: {} }, facts)).toThrow(
      'version-2 recipe: no stack declared or inferred; set worktree.stack',
    )
  })
})
