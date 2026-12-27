import {
  fieldConflict,
  preconditionRequired,
  preconditionRequiredBody,
  revisionConflict,
  revisionConflictBody,
} from '../src/hosted-push-conflict.ts'
import { decidePushGuards, decideTaskUpsert } from '../src/hosted-push-decision.ts'
import {
  type HostedPushChange,
  type PushedTask,
  parseHostedPushItem,
} from '../src/push-contract.ts'

export type FakeTrackerRecord = {
  rows: Map<string, PushedTask>
  reads: string[]
  requests: HostedPushChange[][]
  missingOnRead?: Set<string>
  readTask?: (task: PushedTask) => PushedTask
  beforeGuard?: (request: number, rows: Map<string, PushedTask>) => void
  outcomes?: (changes: HostedPushChange[]) => Array<{
    id: string
    status: 'applied' | 'duplicate' | 'rejected'
    adoptedId?: string
    reason?: string
  }>
}

export function hostedTrackerReadTask(task: PushedTask): PushedTask {
  const { projectId, ...hosted } = task
  return {
    ...hosted,
    project_id: projectId,
    space_id: '01990000-0000-7000-8000-000000000001',
    revision: 2,
    created_at: '2026-11-20T10:00:00.000Z',
    first_seen: '2026-11-20T10:00:00.000Z',
    last_seen: '2026-11-22T14:00:00.000Z',
    updated_at: '2026-11-22T12:00:00Z',
  } as PushedTask
}

function guardConflict(
  change: HostedPushChange,
  current: PushedTask | undefined,
  index: number,
): Response | null {
  const parsed = parseHostedPushItem(change)
  if ('outcome' in parsed) throw new Error(parsed.outcome.reason)
  const decision = decidePushGuards(parsed.input, current)
  if (decision.kind === 'ok') return null
  if (decision.kind === 'precondition-required') {
    const error = preconditionRequired({
      table: parsed.input.table,
      id: parsed.input.id,
      key: decision.key,
      appliedIndex: index,
    })
    return Response.json(preconditionRequiredBody(error, index), { status: error.status })
  }
  const error =
    decision.kind === 'field-conflict'
      ? fieldConflict({
          table: parsed.input.table,
          id: parsed.input.id,
          key: decision.key,
          field: decision.field,
          currentValue: decision.currentValue,
          currentRevision: decision.currentRevision,
          appliedIndex: index,
        })
      : revisionConflict({
          table: parsed.input.table,
          id: parsed.input.id,
          key: decision.key,
          expected: decision.expected,
          current: decision.current,
          appliedIndex: index,
        })
  return Response.json(revisionConflictBody(error, index), { status: error.status })
}

export function fakeTrackerRecordFetch(record: FakeTrackerRecord) {
  return async (input: string, init?: RequestInit) => {
    const url = new URL(input)
    if (init?.method === 'GET') return fakeRecordRead(record, url)
    const changes = JSON.parse(String(init?.body)) as HostedPushChange[]
    record.requests.push(changes)
    record.beforeGuard?.(record.requests.length, record.rows)
    return fakeRecordWrite(record, changes)
  }
}

function fakeRecordRead(record: FakeTrackerRecord, url: URL): Response {
  const id = decodeURIComponent(url.pathname.split('/').at(-1)!)
  record.reads.push(id)
  if (record.missingOnRead?.has(id))
    return Response.json({ error: 'task not found' }, { status: 404 })
  const task = record.rows.get(id) ?? [...record.rows.values()].find((row) => row.key === id)
  if (!task) return Response.json({ error: 'task not found' }, { status: 404 })
  return Response.json({
    task: task && record.readTask ? record.readTask(task) : task,
    comments: [],
    documents: [],
  })
}

function applyFakeRecordChange(next: Map<string, PushedTask>, change: HostedPushChange) {
  if (change.table !== 'hub_task' || change.op !== 'upsert')
    return { id: change.id, status: 'applied' as const }
  const decision = decideTaskUpsert(next.get(change.id) ?? null, change.row, change.fields ?? null)
  if (decision.kind === 'reject')
    return { id: change.id, status: 'rejected' as const, reason: decision.reason }
  if (decision.kind === 'insert' || decision.kind === 'replace') next.set(change.id, decision.row)
  if (decision.kind === 'patch')
    next.set(change.id, { ...next.get(change.id)!, ...decision.values })
  return { id: change.id, status: 'applied' as const }
}

function fakeRecordWrite(record: FakeTrackerRecord, changes: HostedPushChange[]): Response {
  for (const [index, change] of changes.entries()) {
    const conflict = guardConflict(change, record.rows.get(change.id), index)
    if (conflict) return conflict
  }
  const next = new Map(record.rows)
  const outcomes = changes.map((change) => applyFakeRecordChange(next, change))
  record.rows = next
  return Response.json(record.outcomes?.(changes) ?? outcomes)
}
