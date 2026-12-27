import { expect, test } from 'bun:test'
import type { TrackerTask } from '../../../shared/trackers.ts'
import { decidePushGuards } from '../hosted-push-decision.ts'
import { taskRowHostedChange } from '../outbox-row.ts'
import { type PushedTask, parseHostedPushItem } from '../push-contract.ts'
import { hostedTaskFromTaskRow } from '../task-hosted-row.ts'
import type { TaskRow } from '../task-row.ts'
import {
  isGuardedTrackerTaskChange,
  trackerChangeAgainstHosted,
  trackerChangeFromHosted,
  trackerGuardedChange,
} from './tracker-guarded-change.ts'
import {
  retireTrackerRowPlan,
  type TrackerTaskRowPlan,
  trackerTaskFromRow,
  trackerTaskRowPlan,
} from './tracker-row-plan.ts'

const observedAt = '2026-12-02T12:00:00.000Z'
const updatedAt = '2026-12-01T12:00:00.000Z'
const laterUpdatedAt = '2026-12-02T10:00:00.000Z'
const projectRecordId = '01990000-0000-7000-8000-000000002583'
const movedProjectRecordId = '01990000-0000-7000-8000-000000002584'
const parentA = '01990000-0000-7000-8000-000000002585'
const parentB = '01990000-0000-7000-8000-000000002586'

const original: TrackerTask = {
  externalId: 'FIX-1',
  key: 'FIX-1',
  project: 'fixture',
  parentKey: 'FIX-PARENT-A',
  title: 'before',
  status: 'open',
  category: 'open',
  updatedAt,
  assignee: null,
}

function inserted(task: TrackerTask = original, parentRecordId: string | null = parentA): TaskRow {
  return trackerTaskRowPlan({
    task,
    stored: null,
    effectiveKey: task.key,
    parentRecordId,
    at: task.updatedAt ?? observedAt,
    projectRecordId,
  }).row
}

function plan(
  task: TrackerTask,
  options: {
    stored?: TaskRow
    effectiveKey?: string
    parentRecordId?: string | null
    projectId?: string
    mutateStored?: (stored: TaskRow) => void
  } = {},
): TrackerTaskRowPlan {
  const stored = options.stored ?? inserted()
  options.mutateStored?.(stored)
  return trackerTaskRowPlan({
    task,
    stored,
    effectiveKey: options.effectiveKey ?? task.key,
    parentRecordId: options.parentRecordId === undefined ? parentA : options.parentRecordId,
    at: observedAt,
    projectRecordId: options.projectId ?? projectRecordId,
  })
}

function retirementPlan(): TrackerTaskRowPlan {
  const stored = inserted()
  const retired = retireTrackerRowPlan(stored, observedAt, 'out of scope')
  return {
    task: trackerTaskFromRow(retired.row),
    stored,
    row: retired.row,
    changed: retired.changed,
    event: null,
    ambiguousParentKeys: [],
  }
}

function deletionPlan(): TrackerTaskRowPlan {
  const stored = inserted()
  const deleted = plan(
    {
      ...trackerTaskFromRow(stored),
      status: 'deleted',
      category: 'dropped',
      updatedAt: observedAt,
    },
    { stored },
  )
  deleted.row.opened_at = stored.opened_at
  deleted.row.closed_at = stored.closed_at ?? observedAt
  return deleted
}

type InitialShape = { name: string; plan: TrackerTaskRowPlan; sent: boolean }

function initialShapes(): InitialShape[] {
  const noParentTask = { ...original, parentKey: null }
  const noParentStored = inserted(noParentTask, null)
  const doneTask = { ...original, status: 'done', category: 'done' as const }
  const doneStored = inserted(doneTask)
  const doneWithoutClosed = inserted(doneTask)
  doneWithoutClosed.closed_at = null
  const externalMissing = inserted({ ...original, externalId: null })
  const unresolvedProject = inserted()
  unresolvedProject.project_record_id = null
  return [
    {
      name: 'new task',
      plan: trackerTaskRowPlan({
        task: original,
        stored: null,
        effectiveKey: original.key,
        parentRecordId: parentA,
        at: observedAt,
        projectRecordId,
      }),
      sent: true,
    },
    { name: 'title', plan: plan({ ...original, title: 'after' }), sent: true },
    { name: 'status open to done', plan: plan(doneTask), sent: true },
    {
      name: 'status done to open',
      plan: plan(original, { stored: doneStored }),
      sent: true,
    },
    {
      name: 'category only',
      plan: plan({ ...original, category: 'active' }),
      sent: true,
    },
    { name: 'assignee', plan: plan({ ...original, assignee: 'Ava' }), sent: true },
    {
      name: 'updatedAt only',
      plan: plan({ ...original, updatedAt: laterUpdatedAt }),
      sent: true,
    },
    {
      name: 'tracker updatedAt null',
      plan: plan({ ...original, updatedAt: null }),
      sent: false,
    },
    {
      name: 'parent set from none',
      plan: plan(original, { stored: noParentStored, parentRecordId: parentA }),
      sent: true,
    },
    {
      name: 'parent cleared',
      plan: plan(noParentTask, { parentRecordId: null }),
      sent: true,
    },
    {
      name: 'reparent to a resolvable parent',
      plan: plan({ ...original, parentKey: 'FIX-PARENT-B' }, { parentRecordId: parentB }),
      sent: true,
    },
    {
      name: 'reparent to an unresolvable parent',
      plan: plan({ ...original, parentKey: 'FIX-PARENT-B' }, { parentRecordId: null }),
      sent: true,
    },
    {
      name: 'parent resolves later with nothing else changed',
      plan: plan(original, { parentRecordId: parentB }),
      sent: false,
    },
    {
      name: 'title change while the parent first resolves',
      plan: plan({ ...original, title: 'after' }, { parentRecordId: parentB }),
      sent: true,
    },
    {
      name: 'parent not reported',
      plan: plan({ ...original, parentKey: undefined }, { parentRecordId: null }),
      sent: false,
    },
    {
      name: 'external_id only',
      plan: plan({ ...original, externalId: 'external-two' }),
      sent: true,
    },
    {
      name: 'external_id first reported',
      plan: plan(original, { stored: externalMissing }),
      sent: true,
    },
    {
      name: 'title and reparent',
      plan: plan(
        { ...original, title: 'after', parentKey: 'FIX-PARENT-B' },
        { parentRecordId: parentB },
      ),
      sent: true,
    },
    {
      name: 'key rename',
      plan: plan({ ...original, key: 'FIX-RENAMED' }, { effectiveKey: 'FIX-RENAMED' }),
      sent: true,
    },
    {
      name: 'project move',
      plan: plan({ ...original, project: 'moved' }, { projectId: movedProjectRecordId }),
      sent: true,
    },
    {
      name: 'stored retired then reseen',
      plan: plan(original, {
        mutateStored: (stored) => {
          stored.retired_reason = 'out of scope'
        },
      }),
      sent: true,
    },
    {
      name: 'stored updated_at null with matching last_seen',
      plan: plan(original, {
        mutateStored: (stored) => {
          stored.updated_at = null
          stored.last_seen = updatedAt
        },
      }),
      sent: true,
    },
    {
      name: 'closed_at first observed while done is not carried',
      plan: plan({ ...doneTask, title: 'after' }, { stored: doneWithoutClosed }),
      sent: true,
    },
    {
      name: 'projectId first resolves is not carried',
      plan: plan({ ...original, title: 'after' }, { stored: unresolvedProject }),
      sent: true,
    },
    { name: 'deleted by tracker', plan: deletionPlan(), sent: true },
    { name: 'retire out of scope', plan: retirementPlan(), sent: true },
  ]
}

function isNamedExemption(
  change: ReturnType<typeof trackerGuardedChange>,
  plan: TrackerTaskRowPlan,
) {
  if (!plan.stored || change.table !== 'hub_task' || change.op !== 'upsert') return false
  const before = hostedTaskFromTaskRow(plan.stored, plan.row.record_id)
  return before.key !== change.row.key || before.project !== change.row.project
}

function handlingClasses(field: keyof PushedTask, fields: readonly string[]): boolean[] {
  const carriedByGuardedField = fields.includes(field)
  const allowedToRide =
    !carriedByGuardedField &&
    (field === 'updated_at' ||
      field === 'last_seen' ||
      (field === 'closed_at' &&
        (fields.includes('status') || fields.includes('status_category'))) ||
      (field === 'parent_id' && fields.includes('parent_key')))
  const namedExemption = field === 'key' || field === 'project' || field === 'project_name'
  const namedAsNotCarried =
    field === 'projectId' ||
    (field === 'closed_at' && !fields.includes('status') && !fields.includes('status_category'))
  return [carriedByGuardedField, allowedToRide, namedExemption, namedAsNotCarried]
}

test('every initial tracker plan shape is guarded or a named whole-row exemption', () => {
  const shapes = initialShapes()
  const unguarded: string[] = []

  expect(shapes).toHaveLength(26)
  for (const shape of shapes) {
    expect(shape.plan.changed, shape.name).toBe(shape.sent)
    if (!shape.sent) continue
    const change = trackerGuardedChange(shape.plan)
    if (!isGuardedTrackerTaskChange(change) && !isNamedExemption(change, shape.plan))
      unguarded.push(shape.name)
  }
  expect(unguarded).toEqual([])
  const deletion = shapes.find((shape) => shape.name === 'deleted by tracker')
  if (!deletion) throw new Error('deletion shape was not built')
  expect(isGuardedTrackerTaskChange(trackerGuardedChange(deletion.plan))).toBe(true)
})

test('every differing hosted-row field has exactly one collector handling class', () => {
  const differingFields = new Set<keyof PushedTask>()

  for (const shape of initialShapes()) {
    if (!shape.plan.stored) continue
    const before = hostedTaskFromTaskRow(shape.plan.stored, shape.plan.row.record_id)
    const change = trackerGuardedChange(shape.plan)
    if (change.table !== 'hub_task' || change.op !== 'upsert')
      throw new Error(`${shape.name} did not produce a task upsert`)
    const fields = isGuardedTrackerTaskChange(change) ? (change.fields ?? []) : []
    for (const field of Object.keys(change.row) as Array<keyof PushedTask>) {
      if (Object.is(before[field], change.row[field])) continue
      differingFields.add(field)
      expect(
        handlingClasses(field, fields).filter(Boolean),
        `${shape.name}: ${field}`,
      ).toHaveLength(1)
    }
  }

  const expectedDifferingFields = [
    'assignee',
    'closed_at',
    'key',
    'last_seen',
    'opened_at',
    'parent_id',
    'parent_key',
    'project',
    'projectId',
    'project_name',
    'retired_reason',
    'status',
    'status_category',
    'title',
    'updated_at',
  ] satisfies Array<keyof PushedTask>
  expect([...differingFields].sort()).toEqual(expectedDifferingFields.sort())
})

test('closed_at and projectId differences outside their server-owned paths are not carried', () => {
  const doneTask = { ...original, status: 'done', category: 'done' as const }
  const doneWithoutClosed = inserted(doneTask)
  doneWithoutClosed.closed_at = null
  const unresolvedProject = inserted()
  unresolvedProject.project_record_id = null

  // The server sets hosted closed_at on the guarded status transition.
  const closedAt = trackerGuardedChange(
    plan({ ...doneTask, title: 'after' }, { stored: doneWithoutClosed }),
  )
  // Every hosted hub_task gets its project_id at insert.
  const projectId = trackerGuardedChange(
    plan({ ...original, title: 'after' }, { stored: unresolvedProject }),
  )

  for (const [name, change, field] of [
    ['closed_at', closedAt, 'closed_at'],
    ['projectId', projectId, 'projectId'],
  ] as const) {
    expect(isGuardedTrackerTaskChange(change), name).toBe(true)
    if (!isGuardedTrackerTaskChange(change)) throw new Error(`${name} change was not guarded`)
    expect(change.fields, name).toEqual(['title'])
    expect(change.from, name).not.toHaveProperty(field)
    expect(change.fields, name).not.toContain(field)
  }
})

test('parent, empty, and rename changes have their exact wire shapes', () => {
  const reparent = plan({ ...original, parentKey: 'FIX-PARENT-B' }, { parentRecordId: parentB })
  const titleWhileResolved = plan({ ...original, title: 'after' }, { parentRecordId: parentB })
  const externalId = plan({ ...original, externalId: 'external-two' })
  const renamed = plan({ ...original, key: 'FIX-RENAMED' }, { effectiveKey: 'FIX-RENAMED' })
  const reparentChange = trackerGuardedChange(reparent)

  expect(reparentChange).toMatchObject({
    fields: ['parent_key'],
    from: { parent_key: 'FIX-PARENT-A' },
    row: { parent_id: parentB },
  })
  expect(isGuardedTrackerTaskChange(reparentChange)).toBe(true)
  if (!isGuardedTrackerTaskChange(reparentChange)) throw new Error('reparent was not guarded')
  expect(reparentChange.fields).not.toContain('parent_id')
  expect(trackerGuardedChange(titleWhileResolved)).toMatchObject({
    fields: ['title', 'parent_key'],
    from: { title: 'before', parent_key: 'FIX-PARENT-A' },
    row: { parent_id: parentB },
  })
  expect(trackerGuardedChange(externalId)).toMatchObject({ fields: [], from: {} })
  expect(trackerGuardedChange(renamed)).toEqual(taskRowHostedChange(renamed.row))
})

function retryCurrent(row: PushedTask, difference: string): PushedTask {
  switch (difference) {
    case 'identical':
      return row
    case 'title':
      return { ...row, title: 'hosted' }
    case 'parent_id':
      return { ...row, parent_id: parentB }
    case 'key':
      return { ...row, key: 'FIX-OLD' }
    case 'project':
      return { ...row, project: 'old', project_name: 'old' }
    case 'next_document_number':
      return { ...row, next_document_number: 9 }
    case 'closed_at':
      return { ...row, closed_at: observedAt }
    default:
      throw new Error(`unknown retry shape ${difference}`)
  }
}

test('every insert retry shape is guarded or a named whole-row exemption', () => {
  const candidate = trackerTaskRowPlan({
    task: original,
    stored: null,
    effectiveKey: original.key,
    parentRecordId: parentA,
    at: observedAt,
    projectRecordId,
  })
  const initial = trackerGuardedChange(candidate)
  expect(isGuardedTrackerTaskChange(initial)).toBe(true)
  if (!isGuardedTrackerTaskChange(initial)) throw new Error('new task was not guarded')
  const differences = [
    'identical',
    'title',
    'parent_id',
    'key',
    'project',
    'next_document_number',
    'closed_at',
  ]

  expect(differences).toHaveLength(7)
  for (const difference of differences) {
    const current = retryCurrent(initial.row, difference)
    const change = trackerChangeFromHosted(initial, current, candidate)
    const exempt =
      change.table === 'hub_task' &&
      change.op === 'upsert' &&
      (current.key !== change.row.key || current.project !== change.row.project)
    expect(isGuardedTrackerTaskChange(change) || exempt, difference).toBe(true)
  }
})

test('every first and retry shape carries the guard required by its record state', () => {
  for (const shape of initialShapes().filter((candidate) => candidate.sent)) {
    const change = trackerGuardedChange(shape.plan)
    const parsed = parseHostedPushItem(change)
    if ('outcome' in parsed) throw new Error(parsed.outcome.reason)
    const current = shape.plan.stored
      ? hostedTaskFromTaskRow(shape.plan.stored, shape.plan.row.record_id)
      : undefined
    expect(decidePushGuards(parsed.input, current).kind, shape.name).not.toBe(
      'precondition-required',
    )
  }

  const candidate = trackerTaskRowPlan({
    task: original,
    stored: null,
    effectiveKey: original.key,
    parentRecordId: parentA,
    at: observedAt,
    projectRecordId,
  })
  const initial = trackerGuardedChange(candidate)
  if (!isGuardedTrackerTaskChange(initial)) throw new Error('new task was not guarded')
  for (const difference of [
    'identical',
    'title',
    'parent_id',
    'key',
    'project',
    'next_document_number',
    'closed_at',
  ]) {
    const current = retryCurrent(initial.row, difference)
    const retry = trackerChangeFromHosted(initial, current, candidate)
    const parsed = parseHostedPushItem(retry)
    if ('outcome' in parsed) throw new Error(parsed.outcome.reason)
    expect(decidePushGuards(parsed.input, current).kind, difference).not.toBe(
      'precondition-required',
    )
  }
})

test('a rebound rename already held by the record is guarded from hosted values', () => {
  const renamed = plan(
    { ...original, key: 'FIX-RENAMED', title: 'after' },
    {
      effectiveKey: 'FIX-RENAMED',
    },
  )
  const hosted = {
    ...hostedTaskFromTaskRow(renamed.stored!, '01990000-0000-7000-8000-000000002999'),
    id: '01990000-0000-7000-8000-000000002999',
    key: 'FIX-RENAMED',
    body: 'hosted body',
  }
  renamed.row.record_id = hosted.id
  const change = trackerChangeAgainstHosted(hosted, renamed)
  const parsed = parseHostedPushItem(change)
  if ('outcome' in parsed) throw new Error(parsed.outcome.reason)

  expect(change).toMatchObject({ fields: ['title'], from: { title: 'before' } })
  expect(isGuardedTrackerTaskChange(change)).toBe(true)
  if (!isGuardedTrackerTaskChange(change)) throw new Error('rebound rename was not guarded')
  expect(decidePushGuards(parsed.input, hosted).kind).not.toBe('precondition-required')
  expect(change.fields).not.toContain('body')
})
