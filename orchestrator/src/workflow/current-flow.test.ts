import { expect, test } from 'bun:test'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { guardHostedTables } from '../database/hosted-table-guard.ts'
import { projectByName } from '../project/project-read.ts'
import { assertPullRequestTaskCursorAdmission } from '../pull-request/task-cursor-admission.ts'
import {
  flowClosedStepsAndArguments,
  localOpenFlowExists,
  openSessionFlowsInMemberSpaces,
  openSessionFlowsInRegisteredProjects,
} from './current-flow.ts'
import { database, hostedStage } from './task-flow-store-record.fixture.ts'

test('local session reads keep their ordering and the claim existence read is exact', async () => {
  using d = database()
  installRecordApiClient(createMemoryRecordApiClient())
  try {
    const listed = await openSessionFlowsInRegisteredProjects(d, 'session-a', 'fixture')
    const held = await openSessionFlowsInMemberSpaces(d, 'session-a')
    expect(held[0]).toMatchObject({ number: 1, step_slug: 'plan', step_actions: [] })
    expect(listed[0]).toMatchObject({ number: 1, session_id: 'session-a' })
    expect(localOpenFlowExists(d, 'fixture', 'DEV-2234', 'session-a')).toBe(true)
    expect(localOpenFlowExists(d, 'fixture', 'DEV-2234', 'another-session')).toBe(false)
    expect(await flowClosedStepsAndArguments(d, held[0]!.record_id)).toEqual({
      closed: '[]',
      args: '{}',
    })
  } finally {
    installRecordApiClient(null)
  }
})

test('hosted session admission keeps one membership list and PR adds a detail read per stage', async () => {
  using d = guardHostedTables(database(), ['workflow_cursor', 'question'])
  const stage = hostedStage()
  const memory = createMemoryRecordApiClient({ taskFlowStages: [stage] })
  const reads: string[] = []
  const calls = {
    ...memory,
    whoami: async (...args: Parameters<typeof memory.whoami>) => {
      reads.push('identity')
      return memory.whoami(...args)
    },
    readQuestions: async (...args: Parameters<NonNullable<typeof memory.readQuestions>>) => {
      reads.push(args[0].read)
      return {
        items: [
          {
            record_id: stage.stage.id,
            number: stage.stage.number,
            project: 'fixture',
            workflow_slug: 'flow',
            mode_slug: 'default',
            workflow_key: 'DEV-2234',
            step_slug: 'plan',
            step_actions: ['pr-create'],
            state: 'running',
            updated_at: stage.stage.updatedAt,
            open_question_record_id: null,
          },
        ],
      }
    },
    readTaskFlowStage: async (
      ...args: Parameters<NonNullable<typeof memory.readTaskFlowStage>>
    ) => {
      reads.push('stage-by-id')
      return memory.readTaskFlowStage!(...args)
    },
  }
  const previous = process.env.BOTTEGA_RECORD_API_URL
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  installRecordApiClient(calls)
  try {
    expect(localOpenFlowExists(d, 'fixture', 'DEV-2234', 'session-a')).toBe(false)
    expect(reads).toEqual([])
    const held = await openSessionFlowsInMemberSpaces(d, 'session-a')
    expect(held.map(({ number }) => number)).toEqual([1])
    expect(reads).toEqual(['identity', 'open-for-session'])
    reads.length = 0
    const project = projectByName('fixture', d)!
    const admission = await assertPullRequestTaskCursorAdmission({
      command: 'pr create',
      project: { ...project, settings: { ...project.settings, keyPrefixes: ['DEV'] } },
      branch: 'DEV-2234-change',
      database: d,
      checkoutRoots: [],
      env: { CLAUDE_CODE_SESSION_ID: 'session-a' },
    })
    expect(admission).toBeUndefined()
    expect(reads).toEqual(['identity', 'open-for-session', 'stage-by-id'])
  } finally {
    installRecordApiClient(null)
    if (previous === undefined) delete process.env.BOTTEGA_RECORD_API_URL
    else process.env.BOTTEGA_RECORD_API_URL = previous
  }
})
