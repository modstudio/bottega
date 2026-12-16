import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { LifecycleResourceRecord } from '../../../shared/lifecycle-contract.ts'
import { configDocumentSchema } from '../recipe/recipe-schema.ts'
import { provisionTrackedChangeTree } from './change-tree-provision.ts'
import type { LifecycleService } from './lifecycle-service.ts'

const tree: LifecycleResourceRecord = {
  id: '01a28041-4421-7695-a32d-19939cef0d68',
  changeId: '01a28041-4421-7695-a32d-19939cef0d67',
  parentId: null,
  name: null,
  machine: 'machine',
  kind: 'tree',
  path: '/tree',
  branch: 'DEV-2913-work',
  desired: 'present',
  observed: 'present',
  observedAt: null,
  epoch: 1,
  undo: null,
  createdAt: '2026-12-16T00:00:00.000Z',
  updatedAt: '2026-12-16T00:00:00.000Z',
}

test('tracked change provisioning records every child before leasing or creating resources', async () => {
  const recipe = configDocumentSchema.parse({
    worktree: {
      allocate: {
        ports: ['web', 'api'],
        databases: {
          app: {
            engine: 'postgres',
            name: 'ignored_{index}',
            provision: { from: 'template', connection: { key: 'DATABASE_URL' } },
          },
        },
      },
      compose: { files: ['compose.yml'] },
      create: [],
    },
  }).worktree!
  const events: string[] = []
  const rows = new Map<string, LifecycleResourceRecord>()
  const service = {
    writeResourceIntent: async (_change: string, intent: Record<string, unknown>) => {
      const key = `${intent.kind}:${intent.name}`
      events.push(`intent:${key}`)
      const existing = rows.get(key)
      if (existing) return existing
      const row = {
        ...tree,
        id: `01a28041-4421-7695-a32d-19939cef0d${String(rows.size + 1).padStart(2, '0')}`,
        parentId: tree.id,
        name: String(intent.name),
        kind: intent.kind,
        observed: 'unknown',
        undo: intent.undo,
      } as LifecycleResourceRecord
      rows.set(key, row)
      return row
    },
    writeResourceObservation: async (id: string, observation: Record<string, unknown>) => {
      events.push(`observe:${id}:${observation.observed}`)
      return [...rows.values()].find((row) => row.id === id)!
    },
  } as unknown as LifecycleService
  const worktree = {
    path: '/tree',
    branch: 'DEV-2913-work',
    base: 'base',
    repoRoot: '/repo',
    source: 'recipe' as const,
    mintedBranch: 'DEV-2913-work',
  }
  await provisionTrackedChangeTree({
    worktree,
    tree,
    tool: { recipePath: `${PLATFORM_SLUG}.jsonc` },
    runId: 'run',
    changeId: tree.changeId,
    epoch: 1,
    ownerSession: 'session',
    destination: { destinationSpaceId: 'space' },
    service,
    record: () => {},
    recordRecipeResource: () => {},
    claimRecipePort: (request) => {
      events.push(`lease:${request?.block?.label}`)
      return 21_000
    },
    recipe,
    probe: () => true,
    provision: (options) => {
      events.push('provision')
      expect(options.composeProjectName).toBe('t_01a2804144217695a32d19939cef0d68')
      return worktree
    },
  })

  expect(events.slice(0, 4)).toEqual([
    'intent:ports:ports',
    'intent:compose:t_01a2804144217695a32d19939cef0d68',
    'intent:database:t_01a2804144217695a32d19939cef0d68_app',
    'lease:01a2804144217695a32d19939cef0d68',
  ])
  expect(events[4]).toBe('provision')
  expect(events.filter((event) => event.includes(':present'))).toHaveLength(3)
})
