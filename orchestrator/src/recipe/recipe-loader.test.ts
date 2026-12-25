import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DEFAULT_PROJECT_CONFIG_PATH } from '../worktree/worktree-lifecycle.ts'
import { inferredRecipeDocument, loadRecipeAtBase, loadTrackedRecipe } from './recipe-loader.ts'

let directory: string | null = null

afterEach(() => {
  if (directory) rmSync(directory, { recursive: true, force: true })
  directory = null
})

function projectDirectory(): string {
  directory = mkdtempSync(join(tmpdir(), 'orch-recipe-loader-'))
  return directory
}

function git(project: string, ...args: string[]): void {
  const result = Bun.spawnSync(['git', ...args], { cwd: project, stdout: 'pipe', stderr: 'pipe' })
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
}

function committedRepository(files: Record<string, string>): string {
  const project = projectDirectory()
  git(project, 'init', '-q')
  git(project, 'config', 'user.name', 'Fixture')
  git(project, 'config', 'user.email', 'fixture@example.com')
  for (const [path, contents] of Object.entries(files)) {
    writeFileSync(join(project, path), contents)
  }
  git(project, 'add', '.')
  git(project, 'commit', '-qm', 'fixture')
  return project
}

test('the pure synthesis decision requires the marker and an inferable missing source', () => {
  const bunFacts = {
    bunLock: true,
    bunLockb: false,
    composerLock: false,
    packageLock: false,
    composeFile: null,
  }
  expect(inferredRecipeDocument(true, bunFacts, DEFAULT_PROJECT_CONFIG_PATH)).toEqual({
    kind: 'document',
    document: { worktree: { stack: 'bun' } },
  })
  expect(inferredRecipeDocument(false, bunFacts, DEFAULT_PROJECT_CONFIG_PATH)).toEqual({
    kind: 'none',
  })
  expect(
    inferredRecipeDocument(true, { ...bunFacts, bunLock: false }, DEFAULT_PROJECT_CONFIG_PATH),
  ).toEqual({
    kind: 'refusal',
    message: `could not infer a worktree recipe from this repository; declare a worktree recipe (${DEFAULT_PROJECT_CONFIG_PATH}) or commit the stack's lockfile`,
  })
})

describe('inferred recipe loading at a git base', () => {
  test('a Bun lockfile supplies the adapter recipe when the config file is absent', () => {
    const project = committedRepository({ 'bun.lock': '' })
    const loaded = loadRecipeAtBase({
      recipePath: DEFAULT_PROJECT_CONFIG_PATH,
      repoRoot: project,
      recipeInferred: true,
    })
    expect(loaded.recipe.provision?.[0]?.lockfile).toBe('bun.lock')
  })

  test('a committed config file wins over inference', () => {
    const project = committedRepository({
      'bun.lock': '',
      [DEFAULT_PROJECT_CONFIG_PATH]: '{"worktree":{"create":[]}}',
    })
    const loaded = loadRecipeAtBase({
      recipePath: DEFAULT_PROJECT_CONFIG_PATH,
      repoRoot: project,
      recipeInferred: true,
    })
    expect(loaded.recipe).toEqual({ create: [] })
  })

  test('PHP-Docker lock and Compose files supply the adapter recipe', () => {
    const project = committedRepository({
      'composer.lock': '{}',
      'composer.json': '{"require":{"php":"^8.3"}}',
      'compose.yaml': 'services: {}',
    })
    const loaded = loadRecipeAtBase({
      recipePath: DEFAULT_PROJECT_CONFIG_PATH,
      repoRoot: project,
      recipeInferred: true,
    })
    expect(loaded.recipe.provision?.[0]).toMatchObject({
      path: 'vendor',
      lockfile: 'composer.lock',
      prepareCache: 'php-docker',
    })
  })

  test('a missing config without an inferable stack refuses with the remedy', () => {
    const project = committedRepository({ 'README.md': 'fixture' })
    expect(() =>
      loadRecipeAtBase({
        recipePath: DEFAULT_PROJECT_CONFIG_PATH,
        repoRoot: project,
        recipeInferred: true,
      }),
    ).toThrow(
      `declare a worktree recipe (${DEFAULT_PROJECT_CONFIG_PATH}) or commit the stack's lockfile`,
    )
  })

  test("a declared missing config preserves git's read error", () => {
    const project = committedRepository({ 'README.md': 'fixture' })
    expect(() =>
      loadRecipeAtBase({
        recipePath: 'missing-recipe.jsonc',
        repoRoot: project,
      }),
    ).toThrow(/tracked recipe missing-recipe\.jsonc .* could not be read: .*missing-recipe\.jsonc/)
  })
})

describe('tracked recipe loading', () => {
  test('resolves the repository recipe through the Bun adapter with its hub service', () => {
    const repository = resolve(import.meta.dir, '../../..')
    const raw = Bun.JSONC.parse(
      readFileSync(join(repository, DEFAULT_PROJECT_CONFIG_PATH), 'utf8'),
    ) as { worktree: Record<string, unknown> }
    for (const key of ['create', 'refresh', 'serve', 'verifyDown']) {
      expect(raw.worktree).not.toHaveProperty(key)
    }

    const loaded = loadTrackedRecipe(repository, DEFAULT_PROJECT_CONFIG_PATH)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) return
    expect(loaded.recipe?.provision).toHaveLength(1)
    expect(loaded.recipe?.provision?.[0]?.path).toBe('node_modules')
    expect(loaded.recipe?.provision?.[0]?.install).toContain('--frozen-lockfile')
    expect(loaded.recipe?.services).toEqual([
      {
        name: 'hub',
        run: {
          command: 'bun',
          args: ['--no-env-file', 'hub/src/cli.ts', 'serve', '--port', '{ports.hub}'],
        },
        ports: ['hub'],
        ready: { tcp: 'hub' },
        readyTimeoutSeconds: 60,
      },
    ])
  })

  test('accepts JSONC comments and trailing commas', () => {
    const project = projectDirectory()
    writeFileSync(
      join(project, 'recipe.jsonc'),
      '{ // the step name is stable\n "worktree": {"create": [{"name":"create","run":{"command":"true","args":[],},}],},\n}',
    )
    const loaded = loadTrackedRecipe(project, 'recipe.jsonc')
    expect(loaded.ok).toBe(true)
    if (loaded.ok) expect(loaded.recipe?.create[0]?.name).toBe('create')
  })

  test('resolves a stack-only version-2 recipe and records the Bun backend', () => {
    const project = projectDirectory()
    writeFileSync(join(project, 'recipe.jsonc'), '{"worktree":{"stack":"bun"}}')
    const loaded = loadTrackedRecipe(project, 'recipe.jsonc')
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) return
    expect(loaded.recipe).toMatchObject({
      create: [],
      provision: [
        {
          path: 'node_modules',
          method: 'install',
          lockfile: 'bun.lock',
          install: `bun install --frozen-lockfile --backend ${
            process.platform === 'darwin' ? 'clonefile' : 'copyfile'
          }`,
          backend: process.platform === 'darwin' ? 'clonefile' : 'copyfile',
          recipePhase: 'prepare',
        },
      ],
    })
  })

  test('hashes only tracked working-tree schema files', () => {
    const project = projectDirectory()
    mkdirSync(join(project, 'migrations'))
    writeFileSync(join(project, 'migrations', 'tracked.sql'), 'SELECT 1;')
    writeFileSync(
      join(project, 'recipe.jsonc'),
      JSON.stringify({
        worktree: {
          stack: 'bun',
          allocate: {
            databases: {
              app: {
                engine: 'postgres',
                name: 'app',
                provision: { from: 'base', connection: { key: 'DATABASE_URL' } },
              },
            },
          },
          phases: {
            prepare: {
              databases: {
                app: {
                  schema: ['migrations/*.sql'],
                  migrate: { command: 'true', args: [] },
                },
              },
            },
          },
        },
      }),
    )
    git(project, 'init', '-q')
    git(project, 'add', 'recipe.jsonc', 'migrations/tracked.sql')
    const before = loadTrackedRecipe(project, 'recipe.jsonc')
    expect(before.ok).toBeTrue()
    writeFileSync(join(project, 'migrations', 'untracked.sql'), 'SELECT 2;')
    const after = loadTrackedRecipe(project, 'recipe.jsonc')
    expect(after.ok).toBeTrue()
    if (before.ok && after.ok)
      expect(after.recipe?.prepareDatabases?.app?.schemaHash).toBe(
        before.recipe?.prepareDatabases?.app?.schemaHash,
      )
  })

  test('infers Bun and PHP-Docker while an explicit stack overrides inference', () => {
    const project = projectDirectory()
    writeFileSync(join(project, 'bun.lock'), '')
    writeFileSync(join(project, 'recipe.jsonc'), '{"worktree":{"phases":{}}}')
    const bun = loadTrackedRecipe(project, 'recipe.jsonc')
    expect(bun.ok && bun.recipe?.provision?.[0]?.path).toBe('node_modules')

    rmSync(join(project, 'bun.lock'))
    writeFileSync(join(project, 'composer.lock'), '{}')
    writeFileSync(join(project, 'composer.json'), '{"require":{"php":"^8.5"}}')
    writeFileSync(join(project, 'package-lock.json'), '{}')
    writeFileSync(join(project, 'compose.yml'), 'services: {}')
    writeFileSync(join(project, 'recipe.jsonc'), '{"worktree":{"phases":{}}}')
    const php = loadTrackedRecipe(project, 'recipe.jsonc')
    expect(php.ok && php.recipe?.provision?.map((entry) => entry.path)).toEqual([
      'vendor',
      'node_modules',
    ])
    if (php.ok) expect(php.recipe?.compose).toBeUndefined()

    writeFileSync(join(project, 'recipe.jsonc'), '{"worktree":{"stack":"bun"}}')
    const overridden = loadTrackedRecipe(project, 'recipe.jsonc')
    expect(overridden.ok && overridden.recipe?.provision?.[0]?.path).toBe('node_modules')
  })

  test('a version-1 recipe in a PHP-Docker repository needs no require.php', () => {
    const project = projectDirectory()
    writeFileSync(join(project, 'composer.lock'), '{}')
    writeFileSync(join(project, 'composer.json'), '{"require":{}}')
    writeFileSync(join(project, 'compose.yml'), 'services: {}')
    writeFileSync(join(project, 'recipe.jsonc'), '{"worktree":{"create":[]}}')
    const loaded = loadTrackedRecipe(project, 'recipe.jsonc')
    expect(loaded.ok ? null : loaded.errors).toBeNull()

    writeFileSync(join(project, 'recipe.jsonc'), '{"worktree":{"phases":{}}}')
    expect(loadTrackedRecipe(project, 'recipe.jsonc').ok).toBe(false)
  })

  test('refuses version-1 commands beside phases with their path', () => {
    const project = projectDirectory()
    writeFileSync(join(project, 'recipe.jsonc'), '{"worktree":{"stack":"bun","create":[]}}')
    const loaded = loadTrackedRecipe(project, 'recipe.jsonc')
    expect(loaded.ok).toBe(false)
    if (!loaded.ok) {
      expect(loaded.errors.join('\n')).toContain('worktree.create')
      expect(loaded.errors.join('\n')).toContain(
        'version-2 recipe: create is not allowed beside phases; declare it in a phase',
      )
    }
  })

  test('applies version-1 step refinements to version-2 phase steps', () => {
    const project = projectDirectory()
    const cases = [
      {
        steps: [
          { name: 'same', run: { command: 'true', args: [] }, undo: { command: 'true', args: [] } },
          { name: 'same', run: { command: 'true', args: [] }, undo: { command: 'true', args: [] } },
        ],
        message: 'duplicate step name',
      },
      {
        steps: [
          {
            name: 'placeholder',
            run: { command: 'echo', args: ['{ports.missing}'] },
            undo: { command: 'true', args: [] },
          },
        ],
        message: 'undeclared port',
      },
    ]

    for (const entry of cases) {
      writeFileSync(
        join(project, 'recipe.jsonc'),
        JSON.stringify({
          worktree: { stack: 'bun', phases: { provision: { steps: entry.steps } } },
        }),
      )
      const loaded = loadTrackedRecipe(project, 'recipe.jsonc')
      expect(loaded.ok).toBe(false)
      if (!loaded.ok) {
        expect(loaded.errors.join('\n')).toContain('worktree.phases.provision.steps')
        expect(loaded.errors.join('\n')).toContain(entry.message)
      }
    }
  })

  test('validates start declarations without resolving them into executable steps', () => {
    const project = projectDirectory()
    writeFileSync(
      join(project, 'recipe.jsonc'),
      JSON.stringify({
        worktree: {
          stack: 'bun',
          allocate: { ports: ['web'] },
          phases: {
            start: {
              services: [
                {
                  name: 'web',
                  run: { command: 'bun', args: ['dev'] },
                  ports: ['web'],
                  ready: { tcp: 'web' },
                  readyTimeoutSeconds: 10,
                },
              ],
            },
          },
        },
      }),
    )
    const loaded = loadTrackedRecipe(project, 'recipe.jsonc')
    expect(loaded.ok).toBe(true)
    if (loaded.ok) {
      expect(loaded.recipe?.create).toEqual([])
      expect(loaded.recipe?.serve).toBeUndefined()
    }

    writeFileSync(
      join(project, 'recipe.jsonc'),
      '{"worktree":{"stack":"bun","phases":{"start":{"services":[{"name":"web","run":{"command":"true","args":[]},"ready":{"tcp":"missing"}}]}}}}',
    )
    const invalid = loadTrackedRecipe(project, 'recipe.jsonc')
    expect(invalid.ok).toBe(false)
    if (!invalid.ok)
      expect(invalid.errors.join('\n')).toContain('worktree.phases.start.services.0.ready.tcp')
  })

  test('refuses prepare install command fields that cannot survive normalization', () => {
    const project = projectDirectory()
    writeFileSync(
      join(project, 'recipe.jsonc'),
      '{"worktree":{"stack":"bun","phases":{"prepare":{"install":[{"path":"deps","lockfile":"deps.lock","command":{"command":"get","args":[],"cwd":"subdir"}}]}}}}',
    )
    const loaded = loadTrackedRecipe(project, 'recipe.jsonc')
    expect(loaded.ok).toBe(false)
    if (!loaded.ok) {
      expect(loaded.errors.join('\n')).toContain('worktree.phases.prepare.install.0.command')
      expect(loaded.errors.join('\n')).toContain('"cwd"')
    }
  })

  test('validates phase ownership rules before resolution', () => {
    const project = projectDirectory()
    const cases = [
      {
        phases: {
          prepare: {
            databases: {
              app: { schema: ['migrations/*.sql'], migrate: { command: 'migrate', args: [] } },
            },
          },
        },
        message: 'must name an allocate.databases key',
      },
      {
        phases: {
          provision: { steps: [{ name: 'per-tree', run: { command: 'true', args: [] } }] },
        },
        message: 'provision phase steps must declare undo',
      },
      {
        phases: {
          teardown: {
            steps: [
              {
                name: 'outside',
                run: { command: 'true', args: [] },
                undo: { command: 'true', args: [] },
              },
            ],
          },
        },
        message: 'teardown phase steps may not declare undo',
      },
    ]
    for (const entry of cases) {
      writeFileSync(
        join(project, 'recipe.jsonc'),
        JSON.stringify({ worktree: { stack: 'bun', phases: entry.phases } }),
      )
      const loaded = loadTrackedRecipe(project, 'recipe.jsonc')
      expect(loaded.ok).toBe(false)
      if (!loaded.ok) expect(loaded.errors.join('\n')).toContain(entry.message)
    }
  })

  test('returns the resolved path when the file is missing', () => {
    const project = projectDirectory()
    const loaded = loadTrackedRecipe(project, 'missing.jsonc')
    expect(loaded).toEqual({
      ok: false,
      errors: [expect.stringContaining(join(project, 'missing.jsonc'))],
    })
  })

  test('does not infer through a non-ENOENT read error', () => {
    const project = projectDirectory()
    mkdirSync(join(project, 'unreadable.jsonc'))
    writeFileSync(join(project, 'bun.lock'), '')
    const loaded = loadTrackedRecipe(project, 'unreadable.jsonc', true)
    expect(loaded).toEqual({
      ok: false,
      errors: [expect.stringContaining('could not be read')],
    })
  })

  test('returns the path and parse refusal for malformed JSONC', () => {
    const project = projectDirectory()
    writeFileSync(join(project, 'broken.jsonc'), '{ "create": [ }')
    const loaded = loadTrackedRecipe(project, 'broken.jsonc')
    expect(loaded).toEqual({
      ok: false,
      errors: [
        expect.stringContaining(
          `tracked recipe ${join(project, 'broken.jsonc')} could not be parsed as JSONC`,
        ),
      ],
    })
  })

  test('refuses absolute and parent-traversing pointers before reading', () => {
    const project = projectDirectory()
    for (const pointer of ['/tmp/recipe.jsonc', '../recipe.jsonc']) {
      const loaded = loadTrackedRecipe(project, pointer)
      expect(loaded.ok).toBe(false)
      if (!loaded.ok) expect(loaded.errors.join('\n')).toContain('recipe path rule')
    }
  })

  test('reports strict validation errors with their rule and path', () => {
    const project = projectDirectory()
    writeFileSync(join(project, 'recipe.jsonc'), '{"worktree":{"create":[]},"mystery":true}')
    const loaded = loadTrackedRecipe(project, 'recipe.jsonc')
    expect(loaded.ok).toBe(false)
    if (!loaded.ok) {
      expect(loaded.errors.join('\n')).toContain('unknown-key rule')
      expect(loaded.errors.join('\n')).toContain(join(project, 'recipe.jsonc'))
    }
  })

  test('accepts a root schema and no worktree as no lifecycle', () => {
    const project = projectDirectory()
    writeFileSync(join(project, 'recipe.jsonc'), '{"$schema":"schema.json"}')
    expect(loadTrackedRecipe(project, 'recipe.jsonc')).toEqual({ ok: true, recipe: null })
  })

  test('refuses a schema declaration inside worktree', () => {
    const project = projectDirectory()
    writeFileSync(
      join(project, 'recipe.jsonc'),
      '{"worktree":{"$schema":"schema.json","create":[]}}',
    )
    const loaded = loadTrackedRecipe(project, 'recipe.jsonc')
    expect(loaded.ok).toBe(false)
    if (!loaded.ok) expect(loaded.errors.join('\n')).toContain('unknown-key rule')
  })
})
