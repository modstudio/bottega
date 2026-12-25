import { describe, expect, test } from 'bun:test'
import { seedPreflight } from '../worktree/worktree-seed.ts'
import { composerImageTag } from './composer-container.ts'
import { schemaHash } from './database-template-plan.ts'
import { resolvePhasedRecipe } from './phased-recipe.ts'
import type { PhasedRecipeInput } from './recipe-schema.ts'
import { stepCommandPlan } from './recipe-step.ts'
import { reseedSeed, reseedStep } from './tree-reseed.ts'

const facts = {
  platform: 'linux' as const,
  inferredStack: null,
  bunLock: false,
  bunLockb: false,
  composerLock: false,
  packageLock: false,
  composeFile: null,
  phpLine: null,
  uid: 501,
  gid: 20,
  composerCacheDir: '/state/composer-cache',
}
const command = { command: 'true', args: [] }

describe('phased recipe resolution', () => {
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
        { ...facts, composerLock: true, composeFile: 'compose.yaml', phpLine: '8.5' },
      ).create,
    ).toEqual([
      {
        name: 'composer autoload',
        run: {
          command: 'docker',
          args: expect.arrayContaining([composerImageTag('8.5'), 'composer', 'dump-autoload']),
        },
        recipePhase: 'provision',
      },
    ])
  })

  test('starts no inferred PHP services while preserving an explicit compose declaration', () => {
    const detectedPhpDockerFacts = {
      ...facts,
      composerLock: true,
      composeFile: 'docker-compose.yml',
      phpLine: '8.5',
    }
    expect(
      resolvePhasedRecipe({ stack: 'php-docker' }, detectedPhpDockerFacts).compose,
    ).toBeUndefined()

    const compose = {
      files: ['docker-compose.worktree.yml'],
      envFile: '.env.compose',
      wait: false,
    }
    expect(
      resolvePhasedRecipe({ stack: 'php-docker', compose }, detectedPhpDockerFacts).compose,
    ).toEqual(compose)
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
        {
          ...facts,
          inferredStack: 'php-docker',
          composerLock: true,
          composeFile: 'compose.yaml',
          phpLine: '8.5',
        },
      ).provision?.[0]?.path,
    ).toBe('node_modules')
    expect(() => resolvePhasedRecipe({ phases: {} }, facts)).toThrow(
      'version-2 recipe: no stack declared or inferred; set worktree.stack',
    )
  })

  test('carries seeds through version-2 provision and reseed paths', () => {
    const recipe: PhasedRecipeInput = {
      stack: 'bun',
      seeds: {
        choices: ['small', 'full'],
        default: 'small',
        reseed: { name: 'reseed', run: { command: 'reseed', args: ['{seed}'] } },
      },
      phases: {
        provision: {
          steps: [
            {
              name: 'provision',
              run: { command: 'provision', args: ['{seed}'] },
              undo: command,
            },
          ],
        },
      },
    }

    const resolved = resolvePhasedRecipe(recipe, facts)
    expect(resolved.seeds).toEqual({
      choices: ['small', 'full'],
      default: 'small',
      reseed: { name: 'reseed', run: { command: 'reseed', args: ['{seed}'] } },
    })
    expect(
      seedPreflight({
        requested: undefined,
        registerChoices: undefined,
        recipeSeeds: resolved.seeds,
      }),
    ).toEqual({ seed: 'small', refusal: null })
    const withoutDefault = seedPreflight({
      requested: undefined,
      registerChoices: undefined,
      recipeSeeds: { choices: resolved.seeds?.choices ?? [] },
    })
    expect(withoutDefault.refusal).toContain('--seed small')
    expect(withoutDefault.refusal).toContain('--seed full')
    expect(
      stepCommandPlan(resolved.create[0]!.run, resolved.create[0]!.exec, {
        treeRoot: '/tmp/version-2-tree',
        vars: { seed: 'full' },
      }),
    ).toEqual({ ok: true, argv: ['provision', 'full'], cwd: '/tmp/version-2-tree' })
    expect(reseedStep(resolved, '.orch/worktree.jsonc')).toEqual({
      name: 'reseed',
      run: { command: 'reseed', args: ['{seed}'] },
    })
    expect(reseedSeed('full', null, resolved.seeds?.choices ?? [])).toBe('full')
  })
})
