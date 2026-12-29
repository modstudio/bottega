import { expect, test } from 'bun:test'
import { addRun } from '../../test/fixtures/store.ts'
import { db } from '../database/db.ts'
import { releaseRunFailoverAttempts } from './close-out.ts'

test('releasing a failover successor settles every attempt oldest first', async () => {
  const predecessor = addRun({ agent: 'codex', job: 'diagnose', status: 'failed' })
  const successor = addRun({ agent: 'claude', job: 'diagnose', status: 'ok' })
  db().query('UPDATE run SET retry_of_record_id=? WHERE record_id=?').run(predecessor, successor)

  expect(await releaseRunFailoverAttempts(successor)).toMatchObject([
    { runId: predecessor, outcome: 'absent' },
    { runId: successor, outcome: 'absent' },
  ])
})
