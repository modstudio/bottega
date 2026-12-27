import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { db } from '../database/db.ts'
import { listLocalContextItems } from '../doc/context-item-store-sqlite.ts'
import type { CleanupPresentation } from './cleanup.ts'
import { sweepCursorContext, sweepSessionContext } from './cleanup-sweep-context.ts'

function presentation(lines: string[]): CleanupPresentation {
  return {
    log: (...values) => lines.push(values.join(' ')),
    error: (...values) => lines.push(values.join(' ')),
    setExitCode: () => {},
    keptBranchLine: () => '',
  }
}

function addItem(holderKind: 'session' | 'cursor', holderId: string, kind: 'fact' | 'ruling') {
  const at = '2020-01-01T00:00:00.000Z'
  db()
    .query(
      `INSERT INTO context_item(record_id,holder_kind,holder_id,slug,kind,body,source,created_at,updated_at)
       VALUES (?,?,?,?,?,'body','test',?,?)`,
    )
    .run(newRecordId(), holderKind, holderId, kind, kind, at, at)
}

const kinds = (holder: string) => listLocalContextItems(holder).map((item) => item.kind)

test('the sweep keeps a gone session ruling and reports it on one line', async () => {
  const session = newRecordId()
  addItem('session', session, 'fact')
  addItem('session', session, 'ruling')
  const lines: string[] = []

  await sweepSessionContext({
    enabled: true,
    dryRun: false,
    database: db(),
    presentation: presentation(lines),
  })

  expect(kinds(`session:${session}`)).toEqual(['ruling'])
  expect(lines).toContain(`dropped context session:${session}/fact (fact)`)
  expect(lines.at(-1)).toContain('kept 1 ruling on gone sessions')
  expect(lines.at(-1)).toContain(`${PLATFORM_SLUG} agent context show --json --session <id>`)
  expect(lines.at(-1)).toContain(session)
})

test('the sweep removes temporary items of closed cursors only, honoring dry run', async () => {
  const cursors = { done: newRecordId(), abandoned: newRecordId(), running: newRecordId() }
  db().exec('PRAGMA foreign_keys=OFF')
  let number = 7000
  for (const [state, recordId] of Object.entries(cursors)) {
    db()
      .query(
        `INSERT INTO workflow_cursor
          (record_id,number,project,workflow_slug,mode_slug,workflow_key,instance_id,session_id,
           workflow_version_record_id,catalogue_version_record_id,args,total_steps,state,created_at,updated_at)
         VALUES (?,?,'sweep-fixture','explore','default','',?,?,?,?,'{}',3,?,?,?)`,
      )
      .run(
        recordId,
        number++,
        recordId,
        newRecordId(),
        newRecordId(),
        newRecordId(),
        state,
        '2020-01-01T00:00:00.000Z',
        '2020-01-01T00:00:00.000Z',
      )
    addItem('cursor', recordId, 'fact')
    addItem('cursor', recordId, 'ruling')
  }
  db().exec('PRAGMA foreign_keys=ON')
  const sweep = async (dryRun: boolean) => {
    const lines: string[] = []
    await sweepCursorContext({
      enabled: true,
      dryRun,
      database: db(),
      presentation: presentation(lines),
    })
    return lines
  }

  expect(await sweep(true)).toContain(`would drop 1 context item on cursor:${cursors.done}`)
  expect(kinds(`cursor:${cursors.done}`)).toEqual(['fact', 'ruling'])

  await sweep(false)

  expect(kinds(`cursor:${cursors.done}`)).toEqual(['ruling'])
  expect(kinds(`cursor:${cursors.abandoned}`)).toEqual(['ruling'])
  expect(kinds(`cursor:${cursors.running}`)).toEqual(['fact', 'ruling'])
})
