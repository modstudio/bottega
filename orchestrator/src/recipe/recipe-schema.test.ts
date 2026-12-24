import { describe, expect, test } from 'bun:test'
import { VERSION_1_COMMAND_KEYS } from './phased-recipe-validation.ts'
import {
  allocationEnvironmentVariable,
  configDocumentSchema,
  hookBranchName,
  recipeSchema,
  stepPlaceholders,
} from './recipe-schema.ts'

const command: { command: string; args: string[]; cwd?: string } = { command: 'true', args: [] }
const minimal = () => ({ create: [{ name: 'create', run: command }] })

function messages(value: unknown): string[] {
  const parsed = recipeSchema.safeParse(value)
  expect(parsed.success).toBe(false)
  return parsed.success ? [] : parsed.error.issues.map((issue) => issue.message)
}

describe('tracked recipe refusal rules', () => {
  test('pins the version-1 command keys that version 2 drops', () => {
    expect(VERSION_1_COMMAND_KEYS).toEqual([
      'pre',
      'create',
      'refresh',
      'serve',
      'destroy',
      'verifyDown',
      'provision',
    ])
  })

  test('accepts DNS subdomain labels and names invalid or duplicate labels', () => {
    expect(recipeSchema.parse({ create: [], subdomains: ['admin', 'app-2'] }).subdomains).toEqual([
      'admin',
      'app-2',
    ])
    expect(messages({ create: [], subdomains: ['Bad_Label'] }).join('\n')).toContain(
      'subdomain "Bad_Label"',
    )
    expect(messages({ create: [], subdomains: ['app', 'app'] }).join('\n')).toContain(
      'subdomain "app" is duplicated',
    )
  })

  test('accepts dotted subdomain names and refuses invalid or oversized names', () => {
    expect(recipeSchema.parse({ create: [], subdomains: ['app.shulbase'] }).subdomains).toEqual([
      'app.shulbase',
    ])

    for (const entry of ['App.x', 'a..b', '.a', 'a.']) {
      expect(messages({ create: [], subdomains: [entry] }).join('\n')).toContain(
        `subdomain ${JSON.stringify(entry)} must be lowercase DNS labels separated by dots`,
      )
    }

    const oversizedName = Array.from({ length: 4 }, () => 'a'.repeat(63)).join('.')
    const oversizedMessages = messages({ create: [], subdomains: [oversizedName] }).join('\n')
    expect(oversizedMessages).toContain(
      `subdomain ${JSON.stringify(oversizedName)} must be at most 253 characters`,
    )
    expect(oversizedMessages).not.toContain('must be lowercase DNS labels separated by dots')
  })

  test('accepts Compose defaults and refuses empty or escaping paths and unknown keys', () => {
    expect(
      recipeSchema.parse({ compose: { files: ['compose.yaml'] }, create: [] }).compose,
    ).toEqual({ files: ['compose.yaml'], wait: true })
    for (const compose of [
      { files: [] },
      { files: ['../compose.yaml'] },
      { files: ['compose.yaml'], envFile: '/tmp/env' },
      { files: ['compose.yaml'], extra: true },
    ]) {
      expect(recipeSchema.safeParse({ compose, create: [] }).success).toBeFalse()
    }
  })

  test('accepts refresh steps and refuses undo in a refresh step', () => {
    expect(
      recipeSchema.safeParse({
        create: [],
        refresh: [{ name: 'dependencies', run: command }],
      }).success,
    ).toBe(true)
    expect(
      messages({
        create: [],
        refresh: [{ name: 'dependencies', run: command, undo: command }],
      }).join('\n'),
    ).toContain('unknown-key rule')
  })

  test('accepts seed choices and requires the default to be one of them', () => {
    expect(
      recipeSchema.safeParse({
        create: [],
        seeds: {
          choices: ['small', '--bundle=full --budget-mb=700'],
          default: 'small',
          reseed: { name: 'reseed', run: command },
        },
      }).success,
    ).toBe(true)
    expect(
      messages({ create: [], seeds: { choices: ['small'], default: 'full' } }).join('\n'),
    ).toContain('default must be one of seeds.choices')
  })

  test('accepts and preserves seed choices, defaults, and reseed in version 2', () => {
    const parsed = configDocumentSchema.parse({
      worktree: {
        stack: 'bun',
        seeds: {
          choices: ['small', '--bundle=full --budget-mb=700'],
          default: 'small',
          reseed: { name: 'reseed', run: command },
        },
        phases: {},
      },
    })

    expect(parsed.worktree?.seeds).toEqual({
      choices: ['small', '--bundle=full --budget-mb=700'],
      default: 'small',
      reseed: { name: 'reseed', run: command },
    })
  })

  test('names placeholders in text and structured step arguments', () => {
    expect(
      stepPlaceholders({
        name: 'refresh',
        run: {
          command: 'run-{branch}',
          args: ['{ports.web}', { value: '--key={key}', omitWhenEmpty: 'key' }, { expand: 'seed' }],
        },
      }),
    ).toEqual([
      { name: 'branch', allocation: false },
      { name: 'ports.web', allocation: true },
      { name: 'key', allocation: false },
      { name: 'seed', allocation: false },
    ])
  })

  test('accepts the minimal recipe and all three execution contexts', () => {
    expect(
      recipeSchema.safeParse({
        create: [
          { name: 'host', run: command, exec: { where: 'host' } },
          {
            name: 'container',
            run: command,
            exec: { where: 'container', service: 'app' },
          },
          { name: 'user', run: command, exec: { where: 'as-user', user: 'deployer' } },
        ],
      }).success,
    ).toBe(true)
  })

  test('accepts valid provisions and refuses malformed or duplicate entries', () => {
    const omitted = recipeSchema.safeParse({
      create: [],
      provision: [{ path: 'node_modules', method: 'link' }],
    })
    expect(omitted.success).toBe(true)
    if (omitted.success) expect(omitted.data.provision?.[0]?.required).toBe(false)
    expect(
      recipeSchema.safeParse({
        create: [],
        provision: [
          { path: 'node_modules', method: 'link', required: true },
          { path: 'vendor', method: 'clone' },
          {
            path: 'installed',
            method: 'install',
            lockfile: 'bun.lock',
            install: 'bun install --frozen-lockfile',
          },
        ],
      }).success,
    ).toBe(true)
    expect(
      messages({ create: [], provision: [{ path: 'installed', method: 'install' }] }).join('\n'),
    ).toContain('install provision requires lockfile and install')
    expect(
      messages({ create: [], provision: [{ path: '../vendor', method: 'clone' }] }).join('\n'),
    ).toContain('provision path')
    expect(
      messages({ create: [], provision: [{ path: 'vendor', method: 'copy' }] }).join('\n'),
    ).toContain('Invalid option')
    expect(
      messages({ create: [], provision: [{ path: 'vendor', method: 'clone', extra: true }] }).join(
        '\n',
      ),
    ).toContain('unknown-key rule')
    expect(
      messages({
        create: [],
        provision: [
          { path: 'vendor', method: 'clone' },
          { path: 'vendor', method: 'link' },
        ],
      }).join('\n'),
    ).toContain('provision path must be unique')
  })

  test('refuses a lockfile group that mixes install with link or clone', () => {
    expect(
      messages({
        create: [],
        provision: [
          {
            path: 'node_modules',
            method: 'install',
            lockfile: 'bun.lock',
            install: 'bun install --frozen-lockfile',
          },
          {
            path: 'packages/app/node_modules',
            method: 'link',
            lockfile: 'bun.lock',
            install: 'bun install --frozen-lockfile',
          },
        ],
      }).join('\n'),
    ).toContain(
      'provision entries for lockfile "bun.lock" must not mix install paths [node_modules] with link or clone paths [packages/app/node_modules]',
    )
  })

  test('requires one install command throughout a lockfile group', () => {
    expect(
      messages({
        create: [],
        provision: [
          {
            path: 'node_modules',
            method: 'link',
            lockfile: 'bun.lock',
            install: 'bun install --frozen-lockfile',
          },
          {
            path: 'packages/app/node_modules',
            method: 'clone',
            lockfile: 'bun.lock',
            install: 'bun install',
          },
        ],
      }).join('\n'),
    ).toContain('provision entries for lockfile "bun.lock" must agree on install')
  })

  test('refuses an unknown key', () => {
    expect(messages({ ...minimal(), mystery: true }).join('\n')).toContain('unknown-key rule')
  })

  test('refuses duplicate step names anywhere in one recipe', () => {
    expect(
      messages({ ...minimal(), verifyDown: [{ name: 'create', run: command }] }).join('\n'),
    ).toContain('duplicate step name')
  })

  test('catches replacing the unknown-placeholder refusal with permissive validation', () => {
    const recipe = minimal()
    recipe.create[0]!.run = { command: 'true', args: ['{mystery}'] }
    expect(messages(recipe).join('\n')).toContain('unknown placeholder {mystery}')
  })

  test('catches removing tree_exists from the step placeholder allowlist', () => {
    const recipe = minimal()
    recipe.create[0]!.run = { command: 'true', args: ['{tree_exists}'] }
    expect(recipeSchema.safeParse(recipe).success).toBe(true)
  })

  test('accepts browser_host in a recipe step', () => {
    const recipe = minimal()
    recipe.create[0]!.run = { command: 'serve', args: ['--host', '{browser_host}'] }
    expect(recipeSchema.safeParse(recipe).success).toBe(true)
  })

  test('accepts compose.project only when the recipe declares Compose', () => {
    const step = {
      name: 'probe',
      run: { command: 'docker', args: ['compose', '-p', '{compose.project}', 'ps'] },
    }
    expect(messages({ create: [step] }).join('\n')).toContain(
      'placeholder rule: {compose.project} is valid only when the recipe declares compose',
    )
    expect(
      recipeSchema.safeParse({
        compose: { files: ['compose.yaml'] },
        env: [{ path: '.env', contents: 'COMPOSE_PROJECT={compose.project}\n' }],
        create: [step],
      }).success,
    ).toBe(true)
  })

  test('refuses compose.project in literal Compose paths', () => {
    expect(
      messages({
        compose: { files: ['compose.{compose.project}.yaml'] },
        create: [],
      }).join('\n'),
    ).toContain('compose.files cannot use {compose.project}')
    expect(
      messages({
        compose: { files: ['compose.yaml'], envFile: '.env.{compose.project}' },
        create: [],
      }).join('\n'),
    ).toContain('compose.envFile cannot use {compose.project}')
  })

  test('refuses compose.project in serve declarations because notes have no run identity', () => {
    expect(
      messages({
        compose: { files: ['compose.yaml'] },
        create: [],
        serve: {
          default: [
            {
              name: 'web',
              run: { command: 'docker', args: ['compose', '-p', '{compose.project}', 'up'] },
              undo: { command: 'docker', args: ['compose', '-p', '{compose.project}', 'down'] },
            },
          ],
        },
      }).join('\n'),
    ).toContain(
      'serve declarations cannot use {compose.project} because rendered serve notes have no run identity',
    )
  })

  test('accepts the ownership label in tracked steps but not allocation templates', () => {
    expect(
      recipeSchema.safeParse({
        create: [
          {
            name: 'compose',
            run: { command: 'docker', args: ['run', '--label', '{label}'] },
          },
        ],
      }).success,
    ).toBe(true)
    expect(
      messages({ allocate: { strings: { resource: '{label}' } }, create: [] }).join('\n'),
    ).toContain('string allocation "resource" may use only')
  })

  test('refuses a named port that was not declared', () => {
    const recipe = minimal()
    recipe.create[0]!.run = { command: 'true', args: ['{ports.web}'] }
    expect(messages(recipe).join('\n')).toContain('{ports.web} names an undeclared port')
  })

  test('a string allocation may use static values and index but not another allocation', () => {
    expect(
      recipeSchema.safeParse({
        allocate: { strings: { cookie: '{name}-{index}' } },
        create: [],
      }).success,
    ).toBe(true)
    expect(
      messages({
        allocate: { ports: ['web'], strings: { cookie: '{ports.web}' } },
        create: [],
      }).join('\n'),
    ).toContain(
      'placeholder rule: string allocation "cookie" may use only {branch} {name} {base} {key} {seed} {path} {main} {index} {browser_host}',
    )
  })

  test('a database name may use static values and index but not another allocation', () => {
    expect(
      recipeSchema.safeParse({
        allocate: {
          databases: {
            app: { engine: 'postgres', name: '{name}_{index}' },
            audit: { engine: 'mysql', name: '{branch}_audit' },
          },
        },
        create: [],
      }).success,
    ).toBe(true)
    expect(
      messages({
        allocate: {
          ports: ['web'],
          databases: { app: { engine: 'postgres', name: '{ports.web}' } },
        },
        create: [],
      }).join('\n'),
    ).toContain(
      'placeholder rule: database allocation "app" may use only {branch} {name} {base} {key} {seed} {path} {main} {index} {browser_host}',
    )
  })

  test('a database allocation no longer accepts a provider object', () => {
    expect(
      messages({
        allocate: { databases: { app: { kind: 'compose', up: 'up', down: 'down' } } },
        create: [],
      }).join('\n'),
    ).toContain('unknown-key rule')
  })

  test('accepts built-in database provision and applies safe defaults', () => {
    const parsed = recipeSchema.parse({
      allocate: {
        databases: {
          app: {
            engine: 'postgres',
            name: 'app_{index}',
            provision: {
              from: 'app_base',
              connection: { key: 'DATABASE_URL' },
              exec: { where: 'container', service: 'database' },
            },
          },
        },
      },
      create: [],
    })
    expect(parsed.allocate?.databases?.app?.provision).toMatchObject({
      connection: { key: 'DATABASE_URL', file: '.env' },
      reuse: false,
      exec: { where: 'container', service: 'database' },
    })
  })

  test('refuses other provisioners, literal connections, and escaping connection files', () => {
    expect(
      messages({
        allocate: {
          databases: {
            app: {
              engine: 'other',
              name: 'app',
              provision: { from: 'base', connection: { key: 'DATABASE_URL' } },
            },
          },
        },
        create: [],
      }).join('\n'),
    ).toContain('add a project create step')
    for (const connection of [
      'postgres://admin:secret@localhost/app',
      { key: 'DATABASE_URL', file: '../secret.env' },
    ]) {
      expect(
        recipeSchema.safeParse({
          allocate: {
            databases: {
              app: {
                engine: 'postgres',
                name: 'app',
                provision: { from: 'base', connection },
              },
            },
          },
          create: [],
        }).success,
      ).toBeFalse()
    }
  })

  test('refuses absolute and parent-traversing command working directories', () => {
    for (const cwd of ['/tmp/app', 'packages/../other']) {
      const recipe = minimal()
      recipe.create[0]!.run = { ...command, cwd }
      expect(messages(recipe).join('\n')).toContain('cwd rule')
    }
  })

  test('refuses absolute and parent-traversing env paths and inherited paths', () => {
    for (const [field, path] of [
      ['path', '/tmp/.env'],
      ['path', 'config/../.env'],
      ['inherit', '/main/.env'],
      ['inherit', 'config/../.env'],
    ] as const) {
      expect(
        messages({
          create: [],
          env: [{ path: '.env', contents: '', [field]: path }],
        }).join('\n'),
      ).toContain(`env-file ${field} rule`)
    }
  })

  test('refuses duplicate shared names', () => {
    expect(
      messages({
        create: [],
        shared: [
          { name: 'cache', kind: 'path', from: 'cache' },
          { name: 'cache', kind: 'volume', from: 'volume' },
        ],
      }).join('\n'),
    ).toContain('shared-name rule: duplicate shared name "cache" within recipe')
  })

  test('refuses absolute and parent-traversing shared path and volume sources', () => {
    for (const [kind, from] of [
      ['path', '/main/vendor'],
      ['path', 'main/../vendor'],
      ['volume', 'C:\\volumes\\cache'],
      ['volume', 'volumes\\..\\cache'],
    ] as const) {
      expect(
        messages({ create: [], shared: [{ name: 'shared', kind, from }] }).join('\n'),
      ).toContain(`shared from rule: ${kind} "shared"`)
    }
  })

  test('refuses slashes in network and service source identifiers', () => {
    for (const kind of ['network', 'service'] as const) {
      expect(
        messages({
          create: [],
          shared: [{ name: 'shared', kind, from: 'compose/shared' }],
        }).join('\n'),
      ).toContain(`shared from rule: ${kind} "shared" must be an identifier containing no slash`)
    }
  })

  test('refuses absolute and parent-traversing shared targets', () => {
    for (const at of ['/tree/vendor', 'tree/../vendor', 'C:\\tree\\vendor']) {
      expect(
        messages({
          create: [],
          shared: [{ name: 'vendor', kind: 'path', from: 'vendor', at }],
        }).join('\n'),
      ).toContain('shared at rule: shared "vendor"')
    }
  })

  test('refuses shared target collisions naming both declarations', () => {
    const errors = messages({
      create: [],
      shared: [
        { name: 'vendor', kind: 'path', from: 'vendor', at: 'deps' },
        { name: 'modules', kind: 'volume', from: 'modules', at: 'deps' },
      ],
    }).join('\n')
    expect(errors).toContain('shared "vendor" and shared "modules" both declare at "deps"')
  })

  test('refuses a shared target colliding with an env path naming both', () => {
    const errors = messages({
      create: [],
      env: [{ path: '.env', contents: '' }],
      shared: [{ name: 'settings', kind: 'path', from: 'settings', at: '.env' }],
    }).join('\n')
    expect(errors).toContain('shared "settings" at ".env" collides with env path ".env"')
  })

  test('parses every shared kind and defaults targets to source basenames', () => {
    const parsed = recipeSchema.parse({
      create: [],
      shared: [
        { name: 'vendor', kind: 'path', from: 'main/vendor' },
        { name: 'modules', kind: 'volume', from: 'cache/node_modules' },
        { name: 'edge', kind: 'network', from: 'edge' },
        { name: 'redis', kind: 'service', from: 'redis' },
      ],
    })
    expect(parsed.shared?.map((entry) => entry.at)).toEqual([
      'vendor',
      'node_modules',
      'edge',
      'redis',
    ])
  })

  test('rule 1 refuses an allocating create step without undo', () => {
    const recipe = {
      allocate: { ports: ['web'] },
      create: [{ name: 'listen', run: { command: 'serve', args: ['{ports.web}'] } }],
    }
    expect(messages(recipe).join('\n')).toContain('rule 1')
    expect(
      recipeSchema.safeParse({
        ...recipe,
        create: [{ ...recipe.create[0], undo: { command: 'stop', args: ['{ports.web}'] } }],
      }).success,
    ).toBe(true)
  })

  test('rule 1 refuses a serve step without undo', () => {
    expect(
      messages({
        create: [],
        serve: { preview: [{ name: 'web', run: command }] },
      }).join('\n'),
    ).toContain('rule 1: serve step "web" in mode "preview" must declare undo')
  })

  test('refuses allocation names that collide after environment normalization', () => {
    expect(
      messages({
        allocate: { ports: ['api-v2', 'api.v2'] },
        create: [],
      }).join('\n'),
    ).toContain(
      'allocation names "api-v2" and "api.v2" map to the same environment variable BOTTEGA_PORTS_API_V2',
    )
  })

  test('names allocation environment variables', () => {
    expect(allocationEnvironmentVariable('ports', 'hub')).toBe('BOTTEGA_PORTS_HUB')
    expect(allocationEnvironmentVariable('ports', 'api-v2')).toBe('BOTTEGA_PORTS_API_V2')
    expect(allocationEnvironmentVariable('db', 'app-v2')).toBe('BOTTEGA_ORCHESTRATOR_DB_APP_V2')
  })

  test('accepts {db.app.url} only in env contents for a provisioned postgres allocation', () => {
    expect(
      recipeSchema.safeParse({
        allocate: {
          databases: {
            app: {
              engine: 'postgres',
              name: 'app_{index}',
              provision: { from: 'base', connection: { key: 'DATABASE_URL' } },
            },
          },
        },
        env: [{ path: '.env', contents: 'DATABASE_URL={db.app.url}' }],
        create: [],
      }).success,
    ).toBe(true)
  })

  test('refuses {db.app.url} in a step argument', () => {
    const errors = messages({
      allocate: {
        databases: {
          app: {
            engine: 'postgres',
            name: 'app',
            provision: { from: 'base', connection: { key: 'DATABASE_URL' } },
          },
        },
      },
      create: [{ name: 'migrate', run: { command: 'psql', args: ['{db.app.url}'] } }],
    }).join('\n')
    expect(errors).toContain('{db.app.url}')
    expect(errors).toContain('env[].contents')
  })

  test('refuses {db.app.url} for a sqlite allocation', () => {
    const errors = messages({
      allocate: {
        databases: {
          app: {
            engine: 'sqlite',
            name: 'app.db',
            provision: { from: 'base.db', connection: { key: 'DATABASE_URL' } },
          },
        },
      },
      env: [{ path: '.env', contents: 'DATABASE_URL={db.app.url}' }],
      create: [],
    }).join('\n')
    expect(errors).toContain('{db.app.url}')
    expect(errors).toContain('env[].contents')
  })

  test('refuses {db.app.url} for an unprovisioned allocation', () => {
    const errors = messages({
      allocate: {
        databases: { app: { engine: 'postgres', name: 'app' } },
      },
      env: [{ path: '.env', contents: 'DATABASE_URL={db.app.url}' }],
      create: [],
    }).join('\n')
    expect(errors).toContain('{db.app.url}')
    expect(errors).toContain('env[].contents')
  })
})

describe('project config document', () => {
  test('decides keyed, unkeyed, and declared hook branches', () => {
    const defaulted = configDocumentSchema.parse({ worktree: minimal() }).worktree!
    expect(hookBranchName(defaulted.hookBranch, 'alice', 'DEV-2137')).toBe('DEV-2137-alice')
    expect(hookBranchName(defaulted.hookBranch, 'alice', undefined)).toBe('worktree-alice')

    const declared = configDocumentSchema.parse({
      worktree: { ...minimal(), hookBranch: 'session/{key}/{name}' },
    }).worktree!
    expect(hookBranchName(declared.hookBranch, 'alice', 'DEV-2137')).toBe('session/DEV-2137/alice')
    expect(() => hookBranchName(declared.hookBranch, 'alice', undefined)).toThrow('--key')
  })

  test('accepts {key} in hookBranch and refuses unrecognized placeholders', () => {
    expect(
      configDocumentSchema.safeParse({
        worktree: { ...minimal(), hookBranch: 'session/{key}/{name}' },
      }).success,
    ).toBe(true)
    const refused = configDocumentSchema.safeParse({
      worktree: { ...minimal(), hookBranch: 'session/{base}' },
    })
    expect(refused.success).toBe(false)
    if (!refused.success) {
      expect(refused.error.issues[0]?.message).toContain('may use only {name} and {key}')
    }
  })

  test('accepts a nested worktree recipe and an optional root schema', () => {
    expect(
      configDocumentSchema.safeParse({ $schema: 'schema.json', worktree: minimal() }).success,
    ).toBe(true)
    expect(
      configDocumentSchema.safeParse({
        worktree: { ...minimal(), relativePaths: true },
      }).success,
    ).toBe(true)
    expect(
      configDocumentSchema.safeParse({
        worktree: { ...minimal(), relativePaths: 'true' },
      }).success,
    ).toBe(false)
  })

  test('accepts a document with no worktree lifecycle', () => {
    expect(configDocumentSchema.safeParse({}).success).toBe(true)
  })

  test('refuses unknown top-level keys', () => {
    const parsed = configDocumentSchema.safeParse({ mystery: true })
    expect(parsed.success).toBe(false)
    if (!parsed.success) expect(parsed.error.issues[0]?.message).toContain('unknown-key rule')
  })

  test('refuses a schema declaration inside the worktree recipe', () => {
    const parsed = configDocumentSchema.safeParse({
      worktree: { $schema: 'schema.json', ...minimal() },
    })
    expect(parsed.success).toBe(false)
    if (!parsed.success) expect(parsed.error.issues[0]?.message).toContain('unknown-key rule')
  })
})
