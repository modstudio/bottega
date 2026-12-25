import { expect, test } from 'bun:test'
import { addRun } from '../../test/fixtures/store.ts'
import { db } from '../database/db.ts'
import { formatSessionRunResidueCounts, sessionRunResidueCounts } from './session-run-residue.ts'

test('session residue counts only selected runs with non-empty arrays by sandbox kind', () => {
  const host = addRun({ agent: 'codex', job: 'understand', session: 'session' })
  const srt = addRun({ agent: 'claude', job: 'understand', session: 'session' })
  const empty = addRun({ agent: 'codex', job: 'understand', session: 'session' })
  const other = addRun({ agent: 'codex', job: 'understand', session: 'other' })
  const update = db().query('UPDATE run SET sandbox=?,outside_worktree_writes=? WHERE record_id=?')
  update.run('host', '[{"path":"/tmp/host","reason":"present after teardown"}]', host)
  update.run('srt', '[{"path":"/tmp/srt","reason":"present after teardown"}]', srt)
  update.run('host', '[]', empty)
  update.run('host', '[{"path":"/tmp/other","reason":"present after teardown"}]', other)

  const started = performance.now()
  const counts = sessionRunResidueCounts(db(), [host, srt, empty])
  console.log(`session residue guard query: ${(performance.now() - started).toFixed(3)}ms`)
  expect(counts).toEqual([
    { sandbox: 'host', runs: 1 },
    { sandbox: 'srt', runs: 1 },
  ])
  expect(
    formatSessionRunResidueCounts([
      { sandbox: 'host', runs: 1 },
      { sandbox: 'srt', runs: 2 },
    ]),
  ).toEqual([
    'runs with files left outside their tree: host 1',
    'runs with files left outside their tree: srt 2',
  ])
})
