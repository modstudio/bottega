import { afterEach, expect, mock, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { writableDb } from '../database/db.ts'
import { seedWorkflows } from '../workflow/workflow-seeds.ts'
import { fillAbsentProjectSettings } from './project-commands.ts'
import type { ProjectSettings } from './project-settings.ts'
import { projectByName, upsertProject } from './projects.ts'

/** A risk path a newer binary wrote: `weight` is a key this one has never heard of. */
const weightedRiskPath = {
  pattern: '^hub/web/',
  tier: 3,
  reason: 'dashboard',
  firm: true,
  weight: 2,
}

const settingsCarrying = (path: unknown) =>
  ({
    review: { lenses: [], risk: { paths: [path], unlisted: 0 } },
  }) as unknown as ProjectSettings

afterEach(() => mock.restore())

test('fills recipePath while preserving existing worktree settings', async () => {
  const path = mkdtempSync(join(tmpdir(), 'orch-setup-worktree-fill-'))
  const recipePath = `.${PLATFORM_SLUG}/worktree-recipe.jsonc`
  mkdirSync(join(path, `.${PLATFORM_SLUG}`))
  writeFileSync(join(path, recipePath), '{"worktree":{"create":[]}}\n')
  const readonlyProvision = [{ path: 'node_modules', method: 'link' as const }]
  upsertProject({
    recordId: newRecordId(),
    name: 'setup-worktree-fill',
    path,
    settings: {
      worktree: { branch: 'orch/{id}', readonly_provision: readonlyProvision },
    },
  })
  await fillAbsentProjectSettings({
    name: 'setup-worktree-fill',
    fill: { settings: { worktree: { recipePath } } },
  })
  expect(projectByName('setup-worktree-fill')?.settings.worktree).toEqual({
    branch: 'orch/{id}',
    readonly_provision: readonlyProvision,
    recipePath,
  })
})

test('fill-absent judges a supplied key strictly and a stored one leniently', async () => {
  const path = mkdtempSync(join(tmpdir(), 'orch-fill-stored-unknown-'))
  upsertProject({
    recordId: newRecordId(),
    name: 'setup-fill-stored-unknown',
    path,
    settings: settingsCarrying(weightedRiskPath),
  })
  await fillAbsentProjectSettings({
    name: 'setup-fill-stored-unknown',
    fill: { settings: { search: { code: true } } },
  })
  expect(projectByName('setup-fill-stored-unknown')?.settings).toMatchObject({
    search: { code: true },
    review: { risk: { paths: [weightedRiskPath] } },
  })

  upsertProject({
    recordId: newRecordId(),
    name: 'setup-fill-supplied-unknown',
    path: '/projects/setup-fill-supplied-unknown',
    settings: {},
  })
  await expect(
    fillAbsentProjectSettings({
      name: 'setup-fill-supplied-unknown',
      fill: { settings: settingsCarrying(weightedRiskPath) },
    }),
  ).rejects.toThrow('review.risk.paths.0: Unrecognized key: "weight"')
  expect(projectByName('setup-fill-supplied-unknown')?.settings).toEqual({})
})

test('recomputes the branch check when the candidate changes before the write', async () => {
  upsertProject({
    recordId: newRecordId(),
    name: 'setup-fill-race',
    path: '/projects/old',
    settings: {},
  })
  let checks = 0
  const branchChecker = () => {
    checks += 1
    if (checks === 1) {
      upsertProject({
        recordId: newRecordId(),
        name: 'setup-fill-race',
        path: '/projects/new',
        settings: {},
      })
    }
    return { head: 'main', landing: 'main', canonIntegration: null, problems: [] }
  }

  await fillAbsentProjectSettings(
    {
      name: 'setup-fill-race',
      fill: { settings: { trunk: 'main' } },
    },
    { branchChecker },
  )

  expect(checks).toBe(2)
  expect(projectByName('setup-fill-race')).toMatchObject({
    path: '/projects/new',
    settings: { trunk: 'main' },
  })
})

test('a register write refuses a step setting for a step the catalogue does not have', async () => {
  seedWorkflows(writableDb())
  upsertProject({
    recordId: newRecordId(),
    name: 'setup-fill-steps',
    path: mkdtempSync(join(tmpdir(), 'orch-fill-steps-')),
    settings: {},
  })

  await expect(
    fillAbsentProjectSettings({
      name: 'setup-fill-steps',
      fill: { settings: { steps: { 'no-such-step': 'on' } } },
    }),
  ).rejects.toThrow('there is no workflow step "no-such-step"')
})
