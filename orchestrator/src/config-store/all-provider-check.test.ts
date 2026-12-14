import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { ListedConfig, SelectedConfig } from '../../../shared/config-store-read.ts'
import {
  type AllConfigCheckScope,
  checkAllConfigRows,
  configDeleteCommand,
} from './all-provider-check.ts'

const project = (id: string | null, spaceId: string) => ({
  id,
  spaceId,
  destinationSpaceId: spaceId,
})

function row(
  id: string,
  input: Partial<ListedConfig> & Pick<ListedConfig, 'path' | 'ownerSpaceId'>,
): ListedConfig {
  return {
    id,
    path: input.path,
    variable: input.path.replaceAll('/', '_').toUpperCase(),
    type: 'token',
    mode: 'default',
    environment: 'local',
    scope: 'user',
    projectId: null,
    reachSpaceIds: null,
    dekId: 'dek-id',
    hint: 'fixt…cret',
    rowVersion: 1,
    updatedAt: new Date(0).toISOString(),
    ownerSpaceId: input.ownerSpaceId,
    ...input,
  }
}

test('checks every exact row once across scopes and composes refused delete commands', async () => {
  const account = row('account', {
    path: 'cloudflare/token',
    ownerSpaceId: 'personal-space',
  })
  const projectPersonal = row('project-personal', {
    path: 'runpod/api-key',
    type: 'api-key',
    ownerSpaceId: 'project-space',
    projectId: 'project-id',
  })
  const projectShared = row('project-shared', {
    path: 'github/token',
    ownerSpaceId: 'project-space',
    projectId: 'project-id',
    scope: 'space',
    mode: 'test',
  })
  const shadowed = row('shadowed', {
    path: 'github/token',
    ownerSpaceId: 'personal-space',
    projectId: 'project-id',
    mode: 'test',
  })
  const noProjectShared = row('space-shared', {
    path: 'github/token',
    ownerSpaceId: 'project-space',
    scope: 'space',
  })
  const byScope = new Map<string, ListedConfig[]>([
    ['none', [account, noProjectShared]],
    ['project-id', [account, projectPersonal, projectShared, shadowed]],
    ['duplicate-id', [account]],
  ])
  const scopes: AllConfigCheckScope[] = [
    { project: null, load: async () => project(null, 'project-space') },
    { project: 'starship', load: async () => project('project-id', 'project-space') },
    { project: 'duplicate', load: async () => project('duplicate-id', 'project-space') },
  ]
  const report = await checkAllConfigRows({
    scopes,
    spaces: [
      { id: 'personal-space', slug: 'personal' },
      { id: 'project-space', slug: 'work' },
    ],
    personalSpaceId: 'personal-space',
    list: async (selected) => byScope.get(selected.id ?? 'none')!,
    load: async (listed) => ({ ...listed, envelope: 'sealed' }) as SelectedConfig,
    open: async ({ row: selected }) => `secret-${selected.id}`,
    transport: async (url) =>
      new Response(null, {
        status: url === 'https://api.runpod.io/graphql' ? 401 : 403,
      }),
  })
  expect(report.unreachable).toEqual([])
  expect(report.rows.map(({ id }) => id).sort()).toEqual([
    'account',
    'project-personal',
    'project-shared',
    'shadowed',
    'space-shared',
  ])
  expect(report.rows.find(({ id }) => id === 'account')).toMatchObject({
    space: 'personal',
    project: null,
    deleteCommand: `${PLATFORM_SLUG} config delete cloudflare/token --account`,
  })
  expect(report.rows.find(({ id }) => id === 'project-personal')).toMatchObject({
    project: 'starship',
    deleteCommand: `${PLATFORM_SLUG} config delete runpod/api-key --project starship`,
  })
  expect(report.rows.find(({ id }) => id === 'project-shared')).toMatchObject({
    deleteCommand: `${PLATFORM_SLUG} config delete github/token --project starship --shared --mode test`,
  })
  expect(report.rows.find(({ id }) => id === 'space-shared')).toMatchObject({
    deleteCommand: `${PLATFORM_SLUG} config delete github/token --space work --shared`,
  })
})

test('reports unreachable scopes and unchecked non-credential rows without hiding either', async () => {
  const plain = row('plain', {
    path: 'fixture/url',
    type: 'url',
    plainValue: 'https://example.test',
    dekId: null,
    ownerSpaceId: 'space-id',
  })
  const report = await checkAllConfigRows({
    scopes: [
      { project: null, load: async () => project(null, 'space-id') },
      {
        project: 'unreachable',
        load: async () => {
          throw new Error('project binding is unavailable')
        },
      },
    ],
    spaces: [{ id: 'space-id', slug: 'fixture' }],
    personalSpaceId: 'space-id',
    list: async () => [plain],
    load: async (listed) => listed as SelectedConfig,
    open: async () => '',
    transport: async () => new Response(),
  })
  expect(report.unreachable).toEqual([
    {
      status: 'not-reachable',
      project: 'unreachable',
      reason: 'project binding is unavailable',
    },
  ])
  expect(report.rows).toEqual([
    {
      id: 'plain',
      path: 'fixture/url',
      space: 'fixture',
      project: null,
      scope: 'user',
      mode: 'default',
      environment: 'local',
      status: 'unchecked',
      reason: 'not a checked credential type',
    },
  ])
})

test('caps provider requests at eight', async () => {
  const rows = Array.from({ length: 12 }, (_, index) =>
    row(`row-${index}`, {
      path: 'github/token',
      ownerSpaceId: 'space-id',
      mode: index % 2 ? 'test' : 'default',
    }),
  )
  let active = 0
  let maximum = 0
  await checkAllConfigRows({
    scopes: [{ project: null, load: async () => project(null, 'space-id') }],
    spaces: [{ id: 'space-id', slug: 'fixture' }],
    personalSpaceId: 'space-id',
    list: async () => rows,
    load: async (listed) => ({ ...listed, envelope: 'sealed' }) as SelectedConfig,
    open: async ({ row: selected }) => `secret-${selected.id}`,
    transport: async () => {
      active += 1
      maximum = Math.max(maximum, active)
      await Promise.resolve()
      active -= 1
      return new Response()
    },
  })
  expect(maximum).toBe(8)
})

test('delete command composition follows the config delete binding grammar', () => {
  expect(
    configDeleteCommand({
      row: row('fixture', {
        path: 'github/token',
        ownerSpaceId: 'personal-space',
      }),
      project: null,
      space: 'personal',
      personalSpaceId: 'personal-space',
    }),
  ).toBe(`${PLATFORM_SLUG} config delete github/token --account`)
})
