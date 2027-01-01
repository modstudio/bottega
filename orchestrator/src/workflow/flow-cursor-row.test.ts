import { expect, test } from 'bun:test'
import type {
  LifecycleAttemptRecord,
  LifecycleFlowPosition,
} from '../../../shared/lifecycle-contract.ts'
import { flowCursorRow } from './flow-cursor-row.ts'
import type { ClosedStep, CursorReturnedEvent } from './workflow-cursor-trail.ts'

test('projects step history from a change with older evidence outputs', () => {
  const earlier = '2027-01-01T00:00:00.000Z'
  const at = '2027-01-01T00:01:00.000Z'
  const change: LifecycleFlowPosition['change'] = {
    id: 'change',
    projectId: 'project',
    taskKey: null,
    number: 1,
    kind: null,
    currentAt: at,
    attempt: 1,
    mode: 'explore',
    currentStage: 'explore',
    outcome: null,
    ownerSession: 'session',
    ownerMachine: null,
    leaseUntil: null,
    epoch: 1,
    createdAt: earlier,
    updatedAt: at,
    workflowVersionId: 'workflow-version',
    catalogueVersionId: 'catalogue-version',
    arguments: {},
    stepPlan: null,
  }
  const legacy: LifecycleAttemptRecord = {
    id: 'legacy-attempt',
    changeId: change.id,
    stage: 'plan',
    step: 'plan',
    attempt: 1,
    status: 'done',
    epoch: 1,
    outputs: ['ruling:9182', 'attached-text:legacy-text'],
    error: null,
    remedy: null,
    idempotencyKey: null,
    waitName: null,
    waitPayload: null,
    startedAt: earlier,
    endedAt: earlier,
    createdAt: earlier,
    updatedAt: earlier,
  }
  const note: ClosedStep = { n: 1, slug: 'start', note: 'Ready to explore', at }
  const returned: CursorReturnedEvent = {
    event: 'returned',
    from: { n: 2, slug: 'explore' },
    to: { n: 1, slug: 'start' },
    reason: 'Revisit scope',
    callerSession: 'session',
    at,
  }
  const running: LifecycleAttemptRecord = {
    ...legacy,
    id: 'running-attempt',
    stage: 'explore',
    step: 'start',
    status: 'running',
    outputs: [note, returned],
    startedAt: at,
    endedAt: null,
    createdAt: at,
    updatedAt: at,
  }

  const row = flowCursorRow(
    change,
    [legacy, running],
    { project: 'fixture', taskRecordId: null },
    {
      workflow: { slug: 'work', version: 1 },
      catalogue: { version: 1 },
      mode: { slug: 'explore' },
      steps: [{ slug: 'start' }, { slug: 'explore' }],
    },
  )

  expect(row?.closed).toBe(JSON.stringify([note, returned]))
})
