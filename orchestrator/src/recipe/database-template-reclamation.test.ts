import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { databaseTemplateName } from '../lifecycle/change-tree-child-name.ts'
import type { Project } from '../project/project-read.ts'
import { DEFAULT_PROJECT_CONFIG_PATH } from '../worktree/worktree-lifecycle.ts'
import { templateStatePaths } from './database-template-plan.ts'
import { registeredTemplateReclamationReports } from './database-template-reclamation.ts'
import { loadTrackedRecipe } from './recipe-loader.ts'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function output(stdout = '', exitCode: number | null = 0, stderr = '') {
  return { exitCode, stdout: new TextEncoder().encode(stdout), stderr }
}

function fixture(name: string) {
  const root = mkdtempSync(join(tmpdir(), 'orch-template-reclamation-'))
  roots.push(root)
  const projectRoot = join(root, name)
  const stateRoot = join(root, 'state')
  mkdirSync(join(projectRoot, 'migrations'), { recursive: true })
  writeFileSync(join(projectRoot, 'migrations', '001.sql'), 'SELECT 1;')
  writeFileSync(join(projectRoot, '.env'), 'DATABASE_URL=postgres://admin:secret@db.test/app\n')
  writeFileSync(
    join(projectRoot, DEFAULT_PROJECT_CONFIG_PATH),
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
  const initialized = Bun.spawnSync(['git', 'init', '-q'], { cwd: projectRoot, stderr: 'pipe' })
  if (initialized.exitCode !== 0) throw new Error(initialized.stderr.toString())
  const added = Bun.spawnSync(['git', 'add', DEFAULT_PROJECT_CONFIG_PATH, 'migrations/001.sql'], {
    cwd: projectRoot,
    stderr: 'pipe',
  })
  if (added.exitCode !== 0) throw new Error(added.stderr.toString())
  const loaded = loadTrackedRecipe(projectRoot, DEFAULT_PROJECT_CONFIG_PATH, false, name)
  if (!loaded.ok || !loaded.recipe)
    throw new Error(loaded.ok ? 'recipe missing' : loaded.errors.join())
  const current = loaded.recipe.prepareDatabases!.app!.schemaHash
  const project: Project = {
    recordId: `${name}-record`,
    name,
    path: projectRoot,
    stack: null,
    canon: true,
    retiredAt: null,
    settings: {},
  }
  return { project, stateRoot, current }
}

function writeManifest(input: {
  project: Project
  stateRoot: string
  hash: string
  builtAt?: string
}) {
  const paths = templateStatePaths(input.stateRoot, input.project.name, 'app', input.hash)
  mkdirSync(paths.directory, { recursive: true })
  writeFileSync(
    paths.manifest,
    JSON.stringify({
      hash: input.hash,
      project: input.project.name,
      databaseKey: 'app',
      engine: 'postgres',
      builtAt: input.builtAt ?? '2026-12-17T00:00:00.000Z',
    }),
  )
  return paths
}

describe('database template reclamation', () => {
  test('keeps a hash named by a live snapshot', () => {
    const { project, stateRoot } = fixture('live-project')
    const live = 'b'.repeat(64)
    const paths = writeManifest({ project, stateRoot, hash: live })
    const commands: string[] = []
    const reports = registeredTemplateReclamationReports([project], {
      stateRoot,
      liveHashes: () => ({ app: new Set([live]) }),
      runClient: ({ command }) => {
        commands.push(command.argv.join(' '))
        return output(databaseTemplateName(project.name, 'app', live))
      },
    })

    expect(reports).toEqual([])
    expect(existsSync(paths.manifest)).toBeTrue()
    expect(commands).toHaveLength(1)
    expect(commands[0]).toContain('SELECT datname FROM pg_database')
  })

  test('reports a redacted client error, keeps files, and tries a failed template once', () => {
    const { project, stateRoot } = fixture('failed-drop')
    const stale = 'c'.repeat(64)
    const paths = writeManifest({
      project,
      stateRoot,
      hash: stale,
      builtAt: '2026-12-16T00:00:00.000Z',
    })
    writeFileSync(paths.dump, 'recoverable dump')
    writeManifest({
      project,
      stateRoot,
      hash: 'e'.repeat(64),
      builtAt: '2026-12-17T00:00:00.000Z',
    })
    let dropAttempts = 0
    const reports = registeredTemplateReclamationReports([project], {
      stateRoot,
      liveHashes: () => ({}),
      runClient: ({ command }) => {
        if (command.argv.some((part) => part.includes('DROP DATABASE'))) {
          dropAttempts++
          return output('', 1, `client secret error\n${'x'.repeat(600)}`)
        }
        return output(databaseTemplateName(project.name, 'app', stale))
      },
    })

    expect(existsSync(paths.manifest)).toBeTrue()
    expect(existsSync(paths.dump)).toBeTrue()
    expect(dropAttempts).toBe(1)
    const failure = reports.find((report) => report.kind === 'template-unknown')
    expect(failure?.reason).toContain('client *** error ')
    expect(failure?.reason).not.toContain('secret')
    expect(failure?.reason).not.toContain('\n')
    expect(failure?.reason.length).toBeLessThan(600)
    expect(failure?.remedy).toBe(
      `resolve the reported error and rerun \`${PLATFORM_SLUG} machine sweep\``,
    )
  })

  test('reports when the database client cannot start', () => {
    const { project, stateRoot } = fixture('client-not-started')
    writeManifest({
      project,
      stateRoot,
      hash: 'c'.repeat(64),
      builtAt: '2026-12-16T00:00:00.000Z',
    })
    writeManifest({
      project,
      stateRoot,
      hash: 'e'.repeat(64),
      builtAt: '2026-12-17T00:00:00.000Z',
    })
    const reports = registeredTemplateReclamationReports([project], {
      stateRoot,
      liveHashes: () => ({}),
      runClient: ({ command }) =>
        command.argv.some((part) => part.includes('DROP DATABASE'))
          ? output('', null, '')
          : output(),
    })

    expect(reports).toContainEqual({
      project: project.name,
      kind: 'template-unknown',
      reason: expect.stringContaining('psql could not start'),
      remedy: `check that psql runs and that .env is right, then rerun \`${PLATFORM_SLUG} machine sweep\``,
    })
  })

  test("reports the database client's inventory error", () => {
    const { project, stateRoot } = fixture('inventory-failed')
    const reports = registeredTemplateReclamationReports([project], {
      stateRoot,
      liveHashes: () => ({}),
      runClient: () => output('', 1, 'inventory secret failed'),
    })

    expect(reports).toContainEqual({
      project: project.name,
      kind: 'template-unknown',
      reason: `template database inventory failed for ${project.name}/app: inventory *** failed`,
      remedy: `resolve the reported error and rerun \`${PLATFORM_SLUG} machine sweep\``,
    })
  })

  test(`reclaims through the default ${DEFAULT_PROJECT_CONFIG_PATH} path without a declared recipePath`, () => {
    const { project, stateRoot } = fixture('default-recipe')
    const stale = 'd'.repeat(64)
    const paths = writeManifest({
      project,
      stateRoot,
      hash: stale,
      builtAt: '2026-12-16T00:00:00.000Z',
    })
    writeManifest({
      project,
      stateRoot,
      hash: 'f'.repeat(64),
      builtAt: '2026-12-17T00:00:00.000Z',
    })
    const reports = registeredTemplateReclamationReports([project], {
      stateRoot,
      liveHashes: () => ({}),
      runClient: () => output(),
    })

    expect(project.settings.worktree?.recipePath).toBeUndefined()
    expect(existsSync(paths.manifest)).toBeFalse()
    expect(reports).toContainEqual(
      expect.objectContaining({ project: project.name, kind: 'template-reclaimed' }),
    )
  })

  test('reports one project throw and continues with the other project', () => {
    const first = fixture('throwing-project')
    const second = fixture('continuing-project')
    const visited: string[] = []
    const reports = registeredTemplateReclamationReports([first.project, second.project], {
      stateRoot: first.stateRoot,
      liveHashes: () => ({}),
      runClient: (input) => {
        visited.push(input.cwd)
        if (input.cwd === first.project.path) throw new Error('client exploded')
        return output()
      },
    })

    expect(reports).toContainEqual(
      expect.objectContaining({
        project: first.project.name,
        kind: 'template-unknown',
        reason: expect.stringContaining('client exploded'),
        remedy: expect.stringContaining(`${PLATFORM_SLUG} machine sweep`),
      }),
    )
    expect(visited).toContain(second.project.path)
  })
})
