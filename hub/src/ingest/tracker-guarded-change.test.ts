import { expect, test } from 'bun:test'
import type { TrackerTask } from '../../../shared/trackers.ts'
import { taskRowHostedChange } from '../outbox-row.ts'
import { isGuardedTrackerTaskChange, trackerGuardedChange } from './tracker-guarded-change.ts'
import { trackerTaskRowPlan } from './tracker-row-plan.ts'

const at = '2026-12-02T12:00:00.000Z'
const projectRecordId = '01990000-0000-7000-8000-000000002583'
const original: TrackerTask = {
  externalId: 'FIX-1',
  key: 'FIX-1',
  project: 'fixture',
  title: 'before',
  status: 'open',
  category: 'open',
  updatedAt: '2026-12-01T12:00:00.000Z',
  assignee: null,
}

function plan(task: TrackerTask, mutateStored?: (stored: ReturnType<typeof inserted>) => void) {
  const stored = inserted()
  mutateStored?.(stored)
  return trackerTaskRowPlan({
    task,
    stored,
    effectiveKey: task.key,
    parentRecordId: null,
    at,
    projectRecordId,
  })
}

function inserted() {
  return trackerTaskRowPlan({
    task: original,
    stored: null,
    effectiveKey: original.key,
    parentRecordId: null,
    at: original.updatedAt!,
    projectRecordId,
  }).row
}

test('content-only tracker changes compare and patch just the changed content fields', () => {
  const change = trackerGuardedChange(plan({ ...original, title: 'after', assignee: 'Ava' }))

  expect(isGuardedTrackerTaskChange(change)).toBe(true)
  expect(change).toMatchObject({
    table: 'hub_task',
    op: 'upsert',
    fields: ['title', 'assignee'],
    from: { title: 'before', assignee: null },
    row: { title: 'after', assignee: 'Ava' },
  })
  expect(change).not.toHaveProperty('expected_revision')
})

test('a status transition guards status fields while allowing closed_at to move', () => {
  const candidate = plan({ ...original, status: 'done', category: 'done' })
  const change = trackerGuardedChange(candidate)

  expect(isGuardedTrackerTaskChange(change)).toBe(true)
  expect(change).toMatchObject({
    fields: ['status', 'status_category'],
    from: { status: 'open', status_category: 'open' },
    row: { status: 'done', status_category: 'done', closed_at: at },
  })
  expect(change).not.toHaveProperty('expected_revision')
  expect(change).not.toEqual(taskRowHostedChange(candidate.row))
})

test('tracker retirement and opening changes compare their stored values', () => {
  const retired = plan(original, (stored) => {
    stored.retired_reason = 'retired elsewhere'
  })
  const opened = plan(original)
  opened.row.opened_at = at
  const titledRetirement = plan({ ...original, title: 'after' }, (stored) => {
    stored.retired_reason = 'retired elsewhere'
  })

  expect(trackerGuardedChange(retired)).toMatchObject({
    fields: ['retired_reason'],
    from: { retired_reason: 'retired elsewhere' },
    row: { retired_reason: null },
  })
  expect(trackerGuardedChange(opened)).toMatchObject({
    fields: ['opened_at'],
    from: { opened_at: original.updatedAt },
    row: { opened_at: at },
  })
  expect(trackerGuardedChange(titledRetirement)).toMatchObject({
    fields: ['title', 'retired_reason'],
    from: { title: 'before', retired_reason: 'retired elsewhere' },
    row: { title: 'after', retired_reason: null },
  })
})

test('updated_at is guarded alone and rides in the row beside a content edit', () => {
  const updated = plan(original)
  updated.row.updated_at = at
  const titled = plan({ ...original, title: 'after' })
  titled.row.updated_at = at

  expect(trackerGuardedChange(updated)).toMatchObject({
    fields: ['updated_at'],
    from: { updated_at: original.updatedAt },
    row: { updated_at: at },
  })
  expect(trackerGuardedChange(titled)).toMatchObject({
    fields: ['title'],
    from: { title: 'before' },
    row: { title: 'after', updated_at: at },
  })
})

test('a new tracker task is guarded as an insert at revision zero', () => {
  const candidate = trackerTaskRowPlan({
    task: original,
    stored: null,
    effectiveKey: original.key,
    parentRecordId: null,
    at,
    projectRecordId,
  })
  const change = trackerGuardedChange(candidate)

  expect(isGuardedTrackerTaskChange(change)).toBe(true)
  expect(change).toMatchObject({ expected_revision: 0, row: { key: original.key } })
  expect(change).not.toHaveProperty('fields')
  expect(change).not.toHaveProperty('from')
})

test('non-content tracker changes keep the existing whole-row upsert unchanged', () => {
  const cases = [plan({ ...original, key: 'FIX-RENAMED', updatedAt: at })]

  for (const candidate of cases)
    expect(trackerGuardedChange(candidate)).toEqual(taskRowHostedChange(candidate.row))
})
