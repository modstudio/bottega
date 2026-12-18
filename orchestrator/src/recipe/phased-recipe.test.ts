import { describe, expect, test } from 'bun:test'
import { schemaHash } from './database-template-plan.ts'
import { resolvePhasedRecipe } from './phased-recipe.ts'
import type { PhasedRecipeInput } from './recipe-schema.ts'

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
  test('carries declared start services through resolution', () => {
    const services = [
      {
        name: 'web',
        run: { command: 'bun', args: ['run', 'dev'] },
        ports: ['web'],
        ready: { tcp: 'web' },
      },
    ]
    expect(
      resolvePhasedRecipe({ stack: 'bun', phases: { start: { services } } }, facts).services,
    ).toEqual(services)
  })

  test('hashes caller-gathered schema files into prepared database metadata', () => {
    const resolved = resolvePhasedRecipe(
      {
        stack: 'bun',
        allocate: {
          databases: {
            app: {
              engine: 'postgres',
              name: 'app',
              provision: { from: 'base', connection: { key: 'DATABASE_URL', file: '.env' } },
            },
          },
        },
        phases: {
          prepare: {
            databases: {
              app: {
                schema: ['migrations/*.sql'],
                migrate: { command: 'migrate', args: [] },
              },
            },
          },
        },
      },
      {
        ...facts,
        inferredStack: null,
        projectName: 'project',
        schemaFiles: () => [{ path: 'migrations/1.sql', contents: 'CREATE TABLE app();' }],
      },
    )
    expect(resolved.prepareDatabases?.app?.schemaHash).toBe(
      schemaHash([{ path: 'migrations/1.sql', contents: 'CREATE TABLE app();' }]),
    )
  })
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
      destroy: [
        { name: 'per-tree', run: command, recipePhase: 'provision' },
        { name: 'outside', run: command, recipePhase: 'teardown' },
      ],
    })
  })

  test('adds PHP autoload after cached dependencies are cloned', () => {
    expect(
      resolvePhasedRecipe(
        { stack: 'php-docker' },
        { ...facts, composerLock: true, composeFile: 'compose.yaml' },
      ).create,
    ).toEqual([
      {
        name: 'composer autoload',
        run: { command: 'composer', args: ['dump-autoload'] },
        recipePhase: 'provision',
      },
    ])
  })

  test('keeps provision undos when an empty teardown phase is declared', () => {
    const recipe: PhasedRecipeInput = {
      stack: 'bun',
      phases: {
        provision: {
          steps: [
            { name: 'first', run: command, undo: { command: 'undo-first', args: [] } },
            { name: 'second', run: command, undo: { command: 'undo-second', args: [] } },
          ],
        },
        teardown: { steps: [] },
      },
    }

    expect(resolvePhasedRecipe(recipe, facts).destroy).toEqual([
      { name: 'second', run: { command: 'undo-second', args: [] }, recipePhase: 'provision' },
      { name: 'first', run: { command: 'undo-first', args: [] }, recipePhase: 'provision' },
    ])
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
