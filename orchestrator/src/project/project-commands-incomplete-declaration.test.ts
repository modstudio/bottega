import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record-id.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { installResolvedOverrideRequest } from '../../test/override-install.ts'
import { installOverrideRequest } from '../refusal-override/refusal-override-pass.ts'
import { projectCommand } from './project-commands.ts'
import { projectByName, upsertProject } from './projects.ts'

let priorRecordApiUrl: string | undefined
beforeAll(() => {
  priorRecordApiUrl = process.env.BOTTEGA_RECORD_API_URL
  process.env.BOTTEGA_RECORD_API_URL = 'https://record-api.example.test'
})
afterAll(() => {
  if (priorRecordApiUrl === undefined) delete process.env.BOTTEGA_RECORD_API_URL
  else process.env.BOTTEGA_RECORD_API_URL = priorRecordApiUrl
})
afterEach(() => installOverrideRequest(null))

async function setProject(name: string, settings: string): Promise<void> {
  await projectCommand(
    'set',
    ['project', 'set', name],
    {
      has: (flag) => flag === 'settings',
      flag: (flag) => (flag === 'settings' ? settings : undefined),
    },
    { log: () => {}, cwd: () => process.cwd() },
    { requireSpaceMembership: async () => {} },
  )
}

test('project set refuses an incomplete worktree declaration unless the entry passes it', async () => {
  installRecordApiClient({
    ...createMemoryRecordApiClient(),
    whoami: async () => ({
      user: { id: 'user-a' },
      activeSpaceId: 'space-a',
      personalSpaceId: 'space-a',
      memberships: [{ space_id: 'space-a', slug: 'space-a', permission: 'write' as const }],
    }),
  })
  upsertProject({
    recordId: newRecordId(),
    name: 'incomplete-declaration',
    path: '/w/incomplete-declaration',
    settings: { space: 'space-a' },
  })
  const settings = JSON.stringify({
    worktree: { create: { command: 'make-tree', args: ['{path}'] }, remove: 'drop-tree' },
  })
  await expect(setProject('incomplete-declaration', settings)).rejects.toThrow(
    'refusal: project.incomplete-declaration',
  )
  expect(projectByName('incomplete-declaration')?.settings.worktree).toBeUndefined()
  installResolvedOverrideRequest({
    code: 'project.incomplete-declaration',
    reason: 'the fixture checkout declares no worktree recipe',
    type: 'bypass',
    rulingId: null,
  })
  await setProject('incomplete-declaration', settings)
  expect(projectByName('incomplete-declaration')?.settings.worktree).toBeDefined()
})
