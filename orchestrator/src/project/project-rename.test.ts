import { expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record-id.ts'
import { catalogueVersionRecordId, workflowVersionRecordId } from '../../test/fixtures/workflow.ts'
import { db, writeTransaction } from '../database/db.ts'
import { persistLocalProjectSet } from './project-rename.ts'
import { projectByName, upsertProject } from './projects.ts'

const OLD = 'rename-from'
const NEXT = 'rename-to'
const OTHER = 'rename-other'

const PROJECT_ID_NAME_COLUMNS = [
  ['run', 'repo'],
  ['canon_pack', 'project'],
  ['landing', 'project'],
  ['refusal_override', 'project'],
  ['landing_review_carry', 'project'],
  ['landing_triage_snapshot', 'project'],
  ['pull_request_ci', 'project'],
  ['review_read', 'project'],
] as const

const PROJECT_NAME_ONLY_COLUMNS = [
  ['board_claim', 'project'],
  ['board_message', 'author_project'],
  ['board_reach_delivery', 'reader_project'],
  ['branch_landing_record', 'project'],
  ['presence', 'project'],
  ['release_ledger', 'project'],
  ['worker_note_request', 'project'],
  ['workflow_cursor', 'project'],
] as const

function countName(table: string, column: string, value: string): number {
  return (
    db().query(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column}=?`).get(value) as { n: number }
  ).n
}

function seedNameMirrors(projectId: string, otherId: string): void {
  const id = newRecordId
  const d = db()
  d.query(
    `INSERT INTO run (record_id,number,started_at,agent,job,prompt_sha,prompt_bytes,prompt_head,status,repo,project_record_id)
     VALUES (?,1,?,?,?,?,?,?,?,?,?)`,
  ).run(id(), 't', 'codex', 'implement', 'sha', 1, 'p', 'ok', OLD, projectId)
  d.query(
    `INSERT INTO run (record_id,number,started_at,agent,job,prompt_sha,prompt_bytes,prompt_head,status,repo,project_record_id)
     VALUES (?,2,?,?,?,?,?,?,?,?,?)`,
  ).run(id(), 't', 'codex', 'implement', 'sha', 1, 'p', 'ok', OTHER, otherId)
  d.query(
    `INSERT INTO run (record_id,number,started_at,agent,job,prompt_sha,prompt_bytes,prompt_head,status,repo,task_record_id)
     VALUES (?,3,?,?,?,?,?,?,?,?,?)`,
  ).run(id(), 't', 'codex', 'implement', 'sha', 1, 'p', 'ok', OLD, id())
  d.query(
    `INSERT INTO canon_pack (record_id,job,sha256,bytes,doc_count,doc_revisions,compiled_at,findings,project,project_record_id)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
  ).run(id(), 'implement', 'ab', 1, 0, '[]', 't', 0, OLD, projectId)
  d.query(
    `INSERT INTO landing (record_id,project,branch,status,started_at,project_record_id)
     VALUES (?,?,?,?,?,?)`,
  ).run(id(), OLD, 'main', 'queued', 't', projectId)
  d.query(
    `INSERT INTO refusal_override (record_id,code,type,subject_kind,subject_id,disposition,project,branch,tip,tree,reason,at,project_record_id)
     VALUES (?,'c','user','branch','s','accepted',?,?,?,?,?,?,?)`,
  ).run(id(), OLD, 'main', 'tip', 'tree', 'reason', 't', projectId)
  const review = d
    .query(
      `INSERT INTO review (record_id,number,recorded_at,project_record_id) VALUES (?,1,?,?) RETURNING record_id`,
    )
    .get(id(), 't', projectId) as { record_id: string }
  d.query(
    `INSERT INTO landing_review_carry
     (record_id,project,branch,tip,tree,review_record_id,reviewed_commit,reviewed_tree,patch_id,old_base,new_base,at,project_record_id)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(id(), OLD, 'main', 'tip', 'tree', review.record_id, 'c', 't', 'p', 'a', 'b', 't', projectId)
  const read = d
    .query(
      `INSERT INTO review_read (record_id,project,branch,tip,patch_id,path_set,tier,note,recorded_at,project_record_id)
       VALUES (?,?,?,?,?,?,?,?,?,?) RETURNING record_id`,
    )
    .get(id(), OLD, 'main', 'tip', 'p', '[]', 1, 'n', 't', projectId) as { record_id: string }
  const override = d
    .query(
      `INSERT INTO refusal_override (record_id,code,type,subject_kind,subject_id,disposition,project,branch,tip,tree,reason,at,project_record_id)
       VALUES (?,'c','user','branch','s','accepted',?,?,?,?,?,?,?) RETURNING record_id`,
    )
    .get(id(), OTHER, 'side', 'tip', 'tree', 'reason', 't', otherId) as { record_id: string }
  d.query(
    `INSERT INTO landing_triage_snapshot
     (record_id,project,branch,tip,tree,review_record_ids,patch_id,tier,lens_rounds,finding_count,at,read_record_id,override_record_id,project_record_id)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id(),
    OLD,
    'main',
    'tip',
    'tree',
    '[]',
    'p',
    1,
    0,
    0,
    't',
    read.record_id,
    override.record_id,
    projectId,
  )
  d.query(
    `INSERT INTO pull_request_ci
     (record_id,project,project_record_id,pr_number,record_kind,complete,recorded_at)
     VALUES (?,?,?,?, 'collection',1,?)`,
  ).run(id(), OLD, projectId, 42, 't')
  d.query(
    `INSERT INTO doc (record_id,scope,subject,slug,title,body,created_at,updated_at,audiences,project_record_id)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
  ).run(id(), 'project', OLD, 'slug', 'title', 'body', 't', 't', '["technical"]', projectId)
  const doc = d
    .query(`SELECT record_id FROM doc WHERE subject=? AND project_record_id=?`)
    .get(OLD, projectId) as {
    record_id: string
  }
  d.query(
    `INSERT INTO doc_revision
     (record_id,number,doc_record_id,scope,subject,slug,op,title,body,author,reason,at,audiences,project_record_id)
     VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM doc_revision),?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id(),
    doc.record_id,
    'project',
    OLD,
    'slug',
    'create',
    'title',
    'body',
    'a',
    'r',
    't',
    '["technical"]',
    projectId,
  )
  for (const [scope, owner, slug] of [
    ['project', null, 'legacy-project'],
    ['stack', null, 'protected-stack'],
    ['project', otherId, 'protected-other'],
  ] as const) {
    const recordId = id()
    d.query(
      `INSERT INTO doc (record_id,scope,subject,slug,title,body,created_at,updated_at,audiences,project_record_id)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    ).run(recordId, scope, OLD, slug, 'title', 'body', 't', 't', '["technical"]', owner)
    d.query(
      `INSERT INTO doc_revision
       (record_id,number,doc_record_id,scope,subject,slug,op,title,body,author,reason,at,audiences,project_record_id)
       VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM doc_revision),?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      id(),
      recordId,
      scope,
      OLD,
      slug,
      'create',
      'title',
      'body',
      'a',
      'r',
      't',
      '["technical"]',
      owner,
    )
  }
  d.query(
    `INSERT INTO board_claim
     (record_id,project,project_record_id,subject_kind,subject_value,holder_kind,duration_ms,taken_at,renewed_at,lapses_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
  ).run(id(), OLD, projectId, 'task', 'DEV-1', 'operator', 1, 't', 't', 't')
  const messageRecordId = id()
  d.query(
    `INSERT INTO board_message
     (record_id,number,kind,author_kind,body,ack_required,created_at,expires_at,audience,title,author_project)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    messageRecordId,
    1,
    'notice',
    'operator',
    'body',
    0,
    't',
    'later',
    'architects',
    'title',
    OLD,
  )
  d.query(
    `INSERT INTO board_reach_delivery
     (record_id,message_source,message_record_id,reader_session,reader_project,delivery_point,blocked_stop,
      audience,acknowledgement_required,posted_at,session_started_at,posting_timing,concern,recorded_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id(),
    'local',
    messageRecordId,
    'sess',
    OLD,
    'session-start',
    0,
    'architects',
    0,
    't',
    't',
    'before-session',
    'concerned',
    't',
  )
  d.query(
    `INSERT INTO branch_landing_record
     (record_id,project,project_record_id,branch,tip,pr_number,merged_at,recorded_at)
     VALUES (?,?,?,?,?,?,?,?)`,
  ).run(id(), OLD, projectId, 'main', 'tip', 1, 't', 't')
  d.query(
    `INSERT INTO presence (session_id,harness,role,machine,project,project_record_id,cwd,last_seen)
     VALUES (?,?,?,?,?,?,?,?)`,
  ).run('sess-a', 'claude', 'architect', 'm', OLD, projectId, '/w', 't')
  d.query(
    `INSERT INTO release_ledger
     (record_id,project,project_record_id,rung,candidate_commit,rollback,actor,started_at)
     VALUES (?,?,?,?,?,?,?,?)`,
  ).run(id(), OLD, projectId, 'live', 'abc', 0, 'op', 't')
  const run = d
    .query(`SELECT record_id AS id FROM run WHERE project_record_id=?`)
    .get(projectId) as {
    id: string
  }
  d.query(
    `INSERT INTO worker_note_request
     (record_id,run_record_id,text,requested_at,status,project,project_record_id)
     VALUES (?,?,?,?,?,?,?)`,
  ).run(id(), run.id, 'note', 't', 'requested', OLD, projectId)
  d.query(
    `INSERT INTO workflow_cursor
     (record_id,number,project,project_record_id,workflow_slug,mode_slug,instance_id,workflow_version_record_id,catalogue_version_record_id,args,total_steps,created_at,updated_at)
     VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM workflow_cursor),?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id(),
    OLD,
    projectId,
    'wf',
    'mode',
    'inst',
    workflowVersionRecordId(d),
    catalogueVersionRecordId(d),
    '{}',
    1,
    't',
    't',
  )
}

test('a local rename leaves no listed table naming the old project', () => {
  writeTransaction(() => {
    upsertProject({ recordId: newRecordId(), name: OLD, path: '/w/rename-from' })
    upsertProject({ recordId: newRecordId(), name: OTHER, path: '/w/rename-other' })
  })
  const project = projectByName(OLD)
  const other = projectByName(OTHER)
  if (!project || !other) throw new Error('fixture projects were not registered')
  writeTransaction(() => seedNameMirrors(project.recordId, other.recordId))
  persistLocalProjectSet({ recordId: project.recordId }, OLD, NEXT, {
    recordId: project.recordId,
    name: NEXT,
    path: '/w/rename-from',
  })
  expect(projectByName(OLD)).toBeNull()
  expect(projectByName(NEXT)?.recordId).toBe(project.recordId)
  for (const [table, column] of PROJECT_NAME_ONLY_COLUMNS) {
    expect(countName(table, column, OLD), `${table}.${column} kept ${OLD}`).toBe(0)
  }
  for (const [table, column] of PROJECT_ID_NAME_COLUMNS) {
    expect(countName(table, column, OLD), `${table}.${column} changed an unresolved snapshot`).toBe(
      table === 'run' ? 1 : 0,
    )
  }
  expect(countName('run', 'repo', OTHER)).toBe(1)
  expect(countName('refusal_override', 'project', OTHER)).toBe(1)
  for (const table of ['doc', 'doc_revision']) {
    const renamed = db()
      .query(
        `SELECT COUNT(*) AS n FROM ${table}
         WHERE subject=? AND project_record_id=?`,
      )
      .get(OLD, project.recordId) as { n: number }
    expect(renamed.n, `${table} kept a project subject`).toBe(0)
    expect(countName(table, 'subject', OLD), `${table} changed unresolved subjects`).toBe(3)
  }
})
