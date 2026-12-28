import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolvedRecordOrigin } from '../../../shared/record-api-url.ts'
import { installRecordApiClient } from '../../test/fixtures/record-api.ts'
import {
  createRecordContractFixture,
  RECORD_CONTRACT_SPACE_A,
  RECORD_CONTRACT_USER,
  type RecordContractFixture,
} from '../../test/fixtures/record-contract.ts'
import { database } from './workflow-cursor-test.fixture.ts'
import { applyStepTextRestore, previewStepTextRestore } from './workflow-text-restore.ts'
import { stepTextRecordPorts } from './workflow-text-restore-record.ts'
import { promoteWorkflowLocal, setWorkflowLocal } from './workflows.ts'

const id = (suffix: number) => `01990000-0000-7000-8000-00000003070${suffix}`
const [PROJECT, MACHINE, FLOW, STAGE, WORKFLOW, CATALOGUE, TEXT, DOCUMENT] = [
  0, 1, 2, 3, 4, 5, 6, 7,
].map(id) as [string, string, string, string, string, string, string, string]
const BODY = 'Findings.\n\nSecond line, with a trailing newline.\n'

let fixture: RecordContractFixture
let directory: string

beforeAll(async () => {
  fixture = await createRecordContractFixture()
  directory = mkdtempSync(join(tmpdir(), 'step-text-restore-'))
})

afterAll(async () => {
  rmSync(directory, { recursive: true, force: true })
  await fixture?.close()
})

/** A hosted install whose closed stage is pinned to a definition both sides hold. */
async function closedStage() {
  const d = database()
  installRecordApiClient(fixture.client)
  d.query("UPDATE project SET record_id=?,settings=? WHERE name='fixture'").run(
    PROJECT,
    JSON.stringify({
      gate: 'bun run check',
      trunk: 'develop',
      space: 'contract-a',
      docs: { protocol: 'orch-docs' },
      tracker: { protocol: 'hub' },
    }),
  )
  const draft = setWorkflowLocal(
    'contract-restore',
    {
      title: 'contract-restore',
      description: 'record contract restore',
      arguments: [],
      modes: [{ slug: 'default', title: 'Default', default: true, steps: ['score'] }],
    },
    'record contract restore',
    'test',
    d,
  )
  promoteWorkflowLocal('contract-restore', draft.n, 'record contract restore', 'test', d)
  const pinned = (sql: string) => d.query<{ record_id: string }, []>(sql).get()!.record_id
  const version = pinned(
    `SELECT v.record_id FROM workflow_version v JOIN workflow w ON w.record_id=v.workflow_record_id
     WHERE w.slug='contract-restore' AND v.status='production'`,
  )
  const catalogueVersion = pinned(
    "SELECT record_id FROM step_catalogue_version WHERE status='production'",
  )
  d.query('INSERT INTO record_install_binding (id,bound_at,record_origin) VALUES (1,?,?)').run(
    '2026-11-18T00:00:00.000Z',
    resolvedRecordOrigin(),
  )
  const space = RECORD_CONTRACT_SPACE_A
  await fixture.database.exec(`
    RESET ROLE;
    INSERT INTO machine (id,user_id,name,registered_at,last_seen)
    VALUES ('${MACHINE}','${RECORD_CONTRACT_USER}','Contract machine',now(),now());
    INSERT INTO project (id,space_id,name,key_prefixes,created_at)
    VALUES ('${PROJECT}','${space}','fixture',ARRAY['DEV'],now());
    INSERT INTO workflow (id,space_id,slug,created_at,updated_at)
    VALUES ('${WORKFLOW}','${space}','contract-restore',now(),now());
    INSERT INTO workflow_version
      (id,space_id,workflow_id,n,status,definition,author,reason,created_at,updated_at)
    VALUES ('${version}','${space}','${WORKFLOW}',1,'production','{}','test','proof',now(),now());
    INSERT INTO step_catalogue (id,space_id,slug,created_at,updated_at)
    VALUES ('${CATALOGUE}','${space}','proof',now(),now());
    INSERT INTO step_catalogue_version
      (id,space_id,catalogue_id,n,status,definition,author,reason,created_at,updated_at)
    VALUES ('${catalogueVersion}','${space}','${CATALOGUE}',1,'production','{}','test','proof',now(),now());
    INSERT INTO task_flow
      (id,space_id,project_id,state,opening_machine_id,updated_machine_id,revision,created_at,updated_at)
    VALUES ('${FLOW}','${space}','${PROJECT}','done','${MACHINE}','${MACHINE}',1,now(),now());
    INSERT INTO task_flow_stage
      (id,space_id,flow_record_id,project_id,number,workflow,mode,workflow_key,session_id,
       workflow_version_id,catalogue_version_id,arguments,active_ordinal,active_slug,state,
       closed_step_notes,enforcement,total_steps,opened_machine_id,last_advanced_machine_id,revision,created_at,updated_at)
    VALUES ('${STAGE}','${space}','${FLOW}','${PROJECT}',1,'contract-restore','default','DEV-1','session',
      '${version}','${catalogueVersion}','{}',0,'score','done','[]','signed',1,'${MACHINE}','${MACHINE}',1,now(),now());
    INSERT INTO workflow_text_copy
      (id,space_id,workflow_text_record_id,stage_record_id,task_document_reference,copied_at)
    VALUES ('${id(8)}','${space}','${TEXT}','${STAGE}','DEV-1/2','2026-12-01T00:00:00Z');
    SET ROLE record_actor;
  `)
  return d
}

test('a text restores into a closed stage, reads back equal, and a rerun changes nothing', async () => {
  const d = await closedStage()
  let present = true
  const removed: string[] = []
  const ports = {
    record: stepTextRecordPorts(d, fixture.client),
    documents: {
      async export(into: string) {
        mkdirSync(into)
        if (!present) return
        const document = {
          id: DOCUMENT,
          project: 'fixture',
          task_key: 'DEV-1',
          number: 2,
          role: null,
          title: `attached-text:${TEXT} score`,
          body: BODY,
          body_sha256: createHash('sha256').update(BODY).digest('hex'),
        }
        writeFileSync(join(into, 'document.json'), JSON.stringify(document))
      },
      async remove({ id: documentId }: { id: string }) {
        removed.push(documentId)
        present = false
      },
    },
  }
  const preview = await previewStepTextRestore(ports, join(directory, 'run'))
  expect(preview).toContain('restore: 1')
  expect(await fixture.client.readTaskFlowText!(TEXT)).toMatchObject({ text: null })

  const list = join(directory, 'run', 'list.json')
  expect(JSON.parse(readFileSync(list, 'utf8')).entries).toHaveLength(1)
  expect(await applyStepTextRestore(list, ports)).toBe('restored: 1')
  expect((await fixture.client.readTaskFlowText!(TEXT))?.text).toMatchObject({
    body: BODY,
    stepOrdinal: 1,
    stepSlug: 'score',
    createdAt: '2026-12-01T00:00:00.000Z',
  })
  expect(removed).toEqual([DOCUMENT])
  await Bun.sleep(2)
  expect(await applyStepTextRestore(list, ports)).toBe('already removed: 1')
  expect(removed).toEqual([DOCUMENT])
})
