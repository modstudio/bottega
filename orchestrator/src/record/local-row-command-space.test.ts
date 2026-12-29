import { expect, test } from 'bun:test'
import { withRequestedSpace } from '../../../shared/command-space.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { upsertProject } from '../project/projects.ts'
import { localRowCommandSpace } from './local-row-command-space.ts'

test('local row ownership selects a non-active project or the personal space', async () => {
  const personal = newRecordId()
  const team = newRecordId()
  const project = newRecordId()
  upsertProject({
    recordId: project,
    name: 'local-row-space-fixture',
    path: '/fixture/local-row-space',
    stack: 'bun',
    settings: { space: 'team' },
  })
  const client = createMemoryRecordApiClient()
  const identity = await client.whoami()
  installRecordApiClient({
    ...client,
    async whoami() {
      return {
        ...identity,
        activeSpaceId: personal,
        personalSpaceId: personal,
        memberships: [
          { slug: 'personal', space_id: personal, permission: 'write' },
          { slug: 'team', space_id: team, permission: 'write' },
        ],
      }
    },
  })
  try {
    await withRequestedSpace('team', async () => {
      const selected = (await localRowCommandSpace())!
      expect(selected.projectIds).toContain(project)
      expect(selected.includesPersonal).toBe(false)
      expect(() => selected.check(project)).not.toThrow()
      expect(() => selected.check(null)).toThrow(
        'belongs to space personal; retry with --space personal',
      )
    })
    await withRequestedSpace(personal, async () => {
      const selected = (await localRowCommandSpace())!
      expect(selected.projectIds).not.toContain(project)
      expect(selected.includesPersonal).toBe(true)
      expect(() => selected.check(null)).not.toThrow()
      expect(() => selected.check(project)).toThrow(
        'belongs to space team; retry with --space team',
      )
    })
  } finally {
    installRecordApiClient(null)
  }
})
