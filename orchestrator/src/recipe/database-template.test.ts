import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseCommand } from './database-provision-plan.ts'
import { prepareDatabaseTemplates } from './database-template.ts'
import { databaseTemplatePlan, templateStatePaths } from './database-template-plan.ts'
import type { TrackedRecipe } from './recipe-schema.ts'
import type { StepResult } from './recipe-step.ts'

const hash = 'a'.repeat(64)
let directory: string | null = null

afterEach(() => {
  if (directory) rmSync(directory, { recursive: true, force: true })
  directory = null
})

function fixture() {
  directory = mkdtempSync(join(tmpdir(), 'orch-database-template-'))
  const projectRoot = join(directory, 'project')
  const stateRoot = join(directory, 'state')
  mkdirSync(projectRoot)
  const initialized = Bun.spawnSync(['git', 'init', '-q'], {
    cwd: projectRoot,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (initialized.exitCode !== 0) throw new Error(initialized.stderr.toString())
  writeFileSync(join(projectRoot, '.env'), 'DATABASE_URL=postgres://admin:secret@db.test/app\n')
  const recipe: TrackedRecipe = {
    allocate: {
      databases: {
        app: {
          engine: 'postgres',
          name: 'app',
          provision: {
            from: 'base',
            connection: { key: 'DATABASE_URL', file: '.env' },
          },
        },
      },
    },
    prepareDatabases: {
      app: { schemaHash: hash, migrate: { command: 'migrate', args: [] } },
    },
    create: [],
  }
  const input = {
    recipe,
    project: 'project',
    projectRoot,
    treeRoot: projectRoot,
    vars: {},
  }
  const paths = templateStatePaths(stateRoot, 'project', 'app', hash)
  const plan = databaseTemplatePlan({
    engine: 'postgres',
    project: 'project',
    databaseKey: 'app',
    hash,
    dumpPath: paths.dump,
  })
  return { input, paths, plan, stateRoot }
}

function processOutput(stdout = '') {
  return { exitCode: 0, stdout: new TextEncoder().encode(stdout), stderr: '' }
}

function okStep(name: string): StepResult {
  return {
    name,
    phase: 'run',
    status: 'ok',
    exitCode: 0,
    argv: null,
    detail: '',
    durationMs: 0,
    recipePhase: 'prepare',
  }
}

describe('database template build decisions', () => {
  test('reuses a sealed recorded template without running build commands', () => {
    const { input, paths, plan, stateRoot } = fixture()
    mkdirSync(paths.directory, { recursive: true })
    writeFileSync(
      paths.manifest,
      JSON.stringify({
        hash,
        project: 'project',
        databaseKey: 'app',
        engine: 'postgres',
        builtAt: '2026-12-17T00:00:00.000Z',
      }),
    )
    const commands: DatabaseCommand[] = []
    let steps = 0
    const result = prepareDatabaseTemplates(input, {
      stateRoot,
      runClient: ({ command }) => {
        commands.push(command)
        return processOutput(plan.name)
      },
      runRecipeStep: (step) => {
        steps += 1
        return okStep(step.name)
      },
    })

    expect(result.failure).toBeNull()
    expect(commands).toEqual([plan.inspect])
    expect(steps).toBe(0)
    expect(result.recipe.allocate?.databases?.app?.provision?.from).toBe(plan.name)
  })

  test('builds and seals a missing template before writing its manifest', () => {
    const { input, paths, plan, stateRoot } = fixture()
    const commands: DatabaseCommand[] = []
    const steps: string[] = []
    let manifestExistedAtSeal = false
    const result = prepareDatabaseTemplates(input, {
      stateRoot,
      now: () => new Date('2026-12-17T01:02:03.000Z'),
      runClient: ({ command }) => {
        commands.push(command)
        if (command === plan.seal) manifestExistedAtSeal = existsSync(paths.manifest)
        return processOutput()
      },
      runRecipeStep: (step) => {
        steps.push(step.name)
        return okStep(step.name)
      },
    })

    expect(result.failure).toBeNull()
    expect(commands).toEqual([plan.inspect, plan.drop, plan.create, plan.seal!])
    expect(steps).toEqual(['database template app migrate'])
    expect(manifestExistedAtSeal).toBeFalse()
    expect(JSON.parse(readFileSync(paths.manifest, 'utf8'))).toEqual({
      hash,
      project: 'project',
      databaseKey: 'app',
      engine: 'postgres',
      builtAt: '2026-12-17T01:02:03.000Z',
    })
  })

  test('rebuilds when the inspected template has a manifest for another hash', () => {
    const { input, paths, plan, stateRoot } = fixture()
    mkdirSync(paths.directory, { recursive: true })
    writeFileSync(
      paths.manifest,
      JSON.stringify({
        hash: 'b'.repeat(64),
        project: 'project',
        databaseKey: 'app',
        engine: 'postgres',
        builtAt: '2026-12-17T00:00:00.000Z',
      }),
    )
    const commands: DatabaseCommand[] = []
    let migrations = 0
    const result = prepareDatabaseTemplates(input, {
      stateRoot,
      runClient: ({ command }) => {
        commands.push(command)
        return processOutput(command === plan.inspect ? plan.name : '')
      },
      runRecipeStep: (step) => {
        migrations += 1
        return okStep(step.name)
      },
    })

    expect(result.failure).toBeNull()
    expect(commands).toEqual([plan.inspect, plan.drop, plan.create, plan.seal!])
    expect(migrations).toBe(1)
  })
})
