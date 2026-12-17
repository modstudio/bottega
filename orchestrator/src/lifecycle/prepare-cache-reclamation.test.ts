import { expect, test } from 'bun:test'
import { livePrepareKeysFromRows } from './prepare-cache-reclamation.ts'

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
