import { expect, test } from 'bun:test'
import { db } from '../database/db.ts'
import { recordLineageDecision } from './lineage-history.ts'

test('cannot-tell and refused lineage decisions enter monitor history with elapsed time', () => {
  recordLineageDecision({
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
  })
  expect(
    db()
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
})
