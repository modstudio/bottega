import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setRecordLocalByDesign } from '../orchestrator/src/record/record-local-mark.ts'
import type { CatalogueStep } from '../orchestrator/src/workflow/step-catalogue-definition.ts'
import { database } from '../orchestrator/src/workflow/workflow-cursor-test.fixture.ts'
import type { ClosedStep } from '../orchestrator/src/workflow/workflow-cursor-trail.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../orchestrator/test/fixtures/record-api.ts'
import type { LifecycleAttemptRecord } from '../shared/lifecycle-contract.ts'
import { newRecordId } from '../shared/record-id.ts'
import {
  measureWorkflowLifecycleAttemptCursors,
  measureWorkflowLifecycleAttempts,
} from './measure-workflow-lifecycle-attempts.ts'

const catalogue = [
  { slug: 'research', lifecycle: 'plan', step: 'research' },
  { slug: 'cleanup', lifecycle: 'clean' },
  { slug: 'unbound' },
] as CatalogueStep[]
const closed = (n: number, slug: string, skipped = false): ClosedStep => ({
  n,
  slug,
  note: 'done',
  at: '2026-12-25T00:00:00.000Z',
  ...(skipped ? { skipped: { step: 'prior', outcome: ['skip'] } } : {}),
})
const attempt = (n: number): LifecycleAttemptRecord =>
  ({ stage: 'plan', step: 'research', attempt: n }) as LifecycleAttemptRecord

test('measurement ignores unbound cursors', () => {
  expect(
    measureWorkflowLifecycleAttempts({
      cursor: 1,
      encodedArguments: '{}',
      closed: [closed(1, 'research')],
      attempts: [],
      catalogue,
    }),
  ).toEqual({ lines: [], deficit: 0 })
})

test('measurement skips conditional closes and counts repeated identities and gaps', () => {
  const measured = measureWorkflowLifecycleAttempts({
    cursor: 2,
    encodedArguments: '{"change":"change-1"}',
    closed: [
      closed(1, 'research', true),
      closed(2, 'unbound'),
      closed(3, 'research'),
      closed(4, 'research'),
    ],
    attempts: [attempt(4)],
    catalogue,
  })
  expect(measured.lines).toEqual([
    'cursor 2 1 research: skipped',
    'cursor 2 2 unbound: unbound',
    'cursor 2 3 research: plan/research -> attempt 4',
    'cursor 2 4 research: plan/research -> missing',
  ])
  expect(measured.deficit).toBe(1)
})

test('measurement reports engine-owned stages without adding a deficit', () => {
  expect(
    measureWorkflowLifecycleAttempts({
      cursor: 3,
      encodedArguments: '{"change":"change-1"}',
      closed: [closed(1, 'cleanup')],
      attempts: [],
      catalogue,
    }),
  ).toEqual({
    lines: ['cursor 3 1 cleanup: clean -> engine-owned'],
    deficit: 0,
  })
})

test('command measurement reads a change-bound cursor through the workflow store', async () => {
  const priorConfigHome = process.env.BOTTEGA_CONFIG_HOME
  const configHome = mkdtempSync(join(tmpdir(), 'measure-workflow-lifecycle-'))
  process.env.BOTTEGA_CONFIG_HOME = configHome
  installRecordApiClient(createMemoryRecordApiClient())
  try {
    const d = database()
    setRecordLocalByDesign(d, true)
    const version = d
      .query<{ workflow: string; catalogue: string }, []>(
        `SELECT workflow_version.record_id AS workflow,
                step_catalogue_version.record_id AS catalogue
           FROM workflow_version,step_catalogue_version
          WHERE workflow_version.status='production'
            AND step_catalogue_version.status='production'
          ORDER BY workflow_version.n DESC,step_catalogue_version.n DESC LIMIT 1`,
      )
      .get()!
    const cursor = d
      .query<{ number: number }, [string, string, string, string, string]>(
        `INSERT INTO workflow_cursor
          (record_id,number,project,workflow_slug,mode_slug,workflow_key,instance_id,session_id,
           workflow_version_record_id,catalogue_version_record_id,args,ordinal,step_slug,state,
           closed,question,total_steps,created_at,updated_at,enforcement)
         VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM workflow_cursor),'fixture','flow','default',
                 'DEV-MEASURE','',NULL,?,?,?,0,'rebase','done',?,NULL,1,
                 '2026-12-25','2026-12-25','floors') RETURNING number`,
      )
      .get(
        newRecordId(),
        version.workflow,
        version.catalogue,
        JSON.stringify({ change: 'change-measure' }),
        JSON.stringify([closed(1, 'rebase')]),
      )!

    const lines = await measureWorkflowLifecycleAttemptCursors(d, () => ({
      attempts: async () => [
        { stage: 'review', step: 'lenses', attempt: 1 } as LifecycleAttemptRecord,
      ],
    }))

    expect(lines).toContain(`cursor ${cursor.number} 1 rebase: review/lenses -> attempt 1`)
    expect(lines.at(-1)).toBe('Closed steps without a row: 0')
  } finally {
    installRecordApiClient(null)
    if (priorConfigHome === undefined) delete process.env.BOTTEGA_CONFIG_HOME
    else process.env.BOTTEGA_CONFIG_HOME = priorConfigHome
    rmSync(configHome, { recursive: true })
  }
})
