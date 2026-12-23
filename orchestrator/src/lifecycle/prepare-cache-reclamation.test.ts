import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_NAME } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { prepareCacheDirectory } from '../../../shared/state-directory.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { db } from '../database/db.ts'
import { preparePhpDockerCache, reclaimPrepareCache } from '../recipe/prepare-cache.ts'
import type { TrackedRecipe } from '../recipe/recipe-schema.ts'
import { provisionTrackedDependencies } from '../recipe/tracked-recipe.ts'
import type { RecipeSnapshot } from '../recipe/tracked-recipe-types.ts'
import { livePrepareKeys, livePrepareKeysFromRows } from './prepare-cache-reclamation.ts'

test('only snapshots whose resource teardown is incomplete keep their prepare keys', () => {
  const result = livePrepareKeysFromRows([
    {
      project_name: 'project',
      recipe_snapshot: JSON.stringify({ prepareKey: 'live' }),
      resource_teardown: 'pending',
    },
    {
      project_name: 'project',
      recipe_snapshot: JSON.stringify({ prepareKey: 'released' }),
      resource_teardown: 'done',
    },
  ])
  expect(result.error).toBeNull()
  expect([...result.keys.get('project')!]).toEqual(['live'])
})

test('a malformed live snapshot stops reclamation instead of losing its unknown key', () => {
  const result = livePrepareKeysFromRows([
    { project_name: 'project', recipe_snapshot: '{', resource_teardown: 'pending' },
  ])
  expect(result.error).toContain('live recipe snapshot for project is malformed')
})

test('the tracked create writer records a live key that reclamation reads and keeps', () => {
  const root = mkdtempSync(join(tmpdir(), 'orch-live-prepare-key-'))
  const main = join(root, 'main')
  const tree = join(root, 'tree')
  mkdirSync(main)
  mkdirSync(tree)
  writeFileSync(join(tree, 'composer.json'), '{"require":{"php":"^8.5"}}')
  writeFileSync(join(tree, 'composer.lock'), '{"packages":[]}')
  const projectName = `prepare-live-${newRecordId()}`
  const projectId = newRecordId()
  db()
    .query('INSERT INTO project(record_id,name,path,canon) VALUES (?,?,?,1)')
    .run(projectId, projectName, main)
  const runId = addRun({
    agent: 'codex',
    job: 'implement',
    status: 'running',
    projectRecordId: projectId,
  })
  const recipe = {
    provision: [
      {
        path: 'vendor',
        method: 'install',
        lockfile: 'composer.lock',
        install: 'composer install',
        prepareCache: 'php-docker',
      },
    ],
    create: [],
  } satisfies TrackedRecipe
  const snapshot: RecipeSnapshot = {
    source: { path: `${PLATFORM_NAME}.jsonc`, commit: 'fixture' },
    recipe,
    allocations: { index: 1, ports: {}, databases: {}, strings: {} },
  }
  const prepared = preparePhpDockerCache({
    env: process.env,
    project: projectName,
    tree,
    lockfiles: ['composer.lock'],
    platform: process.platform,
    arch: process.arch,
    runner: (_argv, cwd) => {
      mkdirSync(join(cwd, 'vendor'))
      return { exitCode: 0, stdout: '', stderr: '' }
    },
    now: () => '2026-01-01T00:00:00.000Z',
  })
  prepared.complete('fixture')

  try {
    provisionTrackedDependencies(
      {
        tool: { recipePath: `${PLATFORM_NAME}.jsonc` },
        repoRoot: main,
        runId,
        branch: 'DEV-2922-test',
        name: 'tree',
        path: tree,
        projectName,
        browserHost: 'localhost',
        attribute: () => {},
        verify: () => {},
        remove: () => ({ removed: false, detail: 'unused' }),
        removeProvisioned: () => ({ removed: false, detail: 'unused' }),
        withPrepareLock: (run) => run(),
      },
      tree,
      snapshot,
      projectName,
    )
    const live = livePrepareKeys()
    expect(live.error).toBeNull()
    expect(live.keys.get(projectName)).toEqual(new Set([prepared.key]))

    const directory = prepareCacheDirectory(process.env, projectName)
    const writeManifest = (key: string, builtAt: string) => {
      mkdirSync(join(directory, key), { recursive: true })
      writeFileSync(
        join(directory, key, 'manifest.json'),
        JSON.stringify({ key, inputs: [], builtAt, backend: 'fixture' }),
      )
    }
    writeManifest('current', '2026-01-04T00:00:00.000Z')
    writeManifest('previous', '2026-01-03T00:00:00.000Z')
    writeManifest('dead', '2025-01-01T00:00:00.000Z')
    const reclaimed = reclaimPrepareCache({
      directory,
      currentKey: 'current',
      liveKeys: live.keys.get(projectName)!,
    })
    expect(reclaimed.kept).toContain(prepared.key)
    expect(reclaimed.removed).toEqual(['dead'])
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(prepareCacheDirectory(process.env, projectName), { recursive: true, force: true })
  }
})
