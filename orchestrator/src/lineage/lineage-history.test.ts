import { expect, test } from 'bun:test'
import { migratedTestDatabase } from '../database/test-database.fixture.ts'
import { appendMonitorInvocation } from '../monitor/monitor-condition-append.ts'
import { recordLineageDecision } from './lineage-history.ts'

test('cannot-tell and refused lineage decisions enter monitor history with elapsed time', () => {
  const database = migratedTestDatabase()
  recordLineageDecision(
    {
      evidence: 'missing',
      target: 'target',
      kind: 'release',
      result: {
        answer: 'cannot-tell',
        relation: 'cannot-tell',
        reason: 'missing object',
        establishingCommand: 'git fetch --all --prune',
        elapsedMs: 12.5,
      },
    },
    {
      append: (input) =>
        appendMonitorInvocation(input, {
          database: () => database,
          now: () => '2026-12-13T00:00:00.000Z',
        }),
      warn: () => {},
    },
  )
  expect(
    database
      .query(
        `SELECT kind,subject,age_ms,detail,action FROM monitor_condition
         WHERE kind='lineage-cannot-tell' ORDER BY number DESC LIMIT 1`,
      )
      .get(),
  ).toEqual({
    kind: 'lineage-cannot-tell',
    subject: 'release:missing->target',
    age_ms: 12.5,
    detail: 'cannot-tell: missing object',
    action: 'git fetch --all --prune',
  })
  database.close()
})

test('a recorder failure warns without escaping to the lineage caller', () => {
  const warnings: string[] = []
  expect(() =>
    recordLineageDecision(
      {
        evidence: 'missing',
        target: 'target',
        kind: 'release',
        result: {
          answer: 'cannot-tell',
          relation: 'cannot-tell',
          reason: 'missing object',
          establishingCommand: 'git fetch --all --prune',
          elapsedMs: 12.5,
        },
      },
      {
        append: () => {
          throw new Error('store unavailable')
        },
        warn: (message) => warnings.push(message),
      },
    ),
  ).not.toThrow()
  expect(warnings).toEqual(['could not record lineage cannot-tell decision: store unavailable'])
})
