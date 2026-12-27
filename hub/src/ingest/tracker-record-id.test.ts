import { beforeEach, expect, test } from 'bun:test'
import type { TrackerTask } from '../../../shared/trackers.ts'
import { declareFixtureProjectSpace } from '../../test/fixture-project-space.ts'
import { resetFixtureStore } from '../../test/run-fixtures.ts'
import { db } from '../db.ts'
import { projectRecordIdFor } from '../project-record-id.ts'
import { trackerTaskRowPlan } from './tracker-row-plan.ts'
import { writeTrackerCache } from './trackers.ts'

declareFixtureProjectSpace('fixture', 'fixture-space')

const at = '2026-12-27T12:00:00.000Z'

beforeEach(resetFixtureStore)

for (const externalId of ['tracker-1', null]) {
  test(`signed-out and hosted paths derive the same task id with external id ${externalId}`, () => {
    const task: TrackerTask = {
      externalId,
      key: 'FIX-1',
      project: 'fixture',
      title: 'Fixture',
      status: 'open',
      category: 'open',
      updatedAt: at,
      assignee: null,
    }
    writeTrackerCache([task], at, [])
    const local = db()
      .query<{ record_id: string }, [string]>('SELECT record_id FROM task WHERE key=?')
      .get(task.key)!
    const hosted = trackerTaskRowPlan({
      task,
      stored: null,
      effectiveKey: task.key,
      parentRecordId: null,
      at,
      projectRecordId: projectRecordIdFor(task.project),
    })

    expect(local.record_id).toBe(hosted.row.record_id)
  })
}
