import type { SQL } from 'bun'
import { bindTenant } from '../../../shared/record/tenant.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import type { succeeds } from '../../test/fixtures/postgres-rls.ts'
import { FLOW_QUESTION_TASK } from '../workflow/flow-question-contract.fixture.ts'
import type { HostedFlowTextFixture } from '../workflow/flow-text-contract.fixture.ts'
import { machineId } from './machine-identity.ts'
import type { RecordQuestionClient } from './record-api-client-question.ts'
import { recordPool } from './record-pool.ts'
import type { QuestionReadInput } from './record-question-contract.ts'
import { readRecordQuestionRows } from './record-question-read.ts'
import { writeRecordQuestion } from './record-question-write.ts'
import { RecordTaskFlowError, readRecordTaskFlowText } from './record-task-flow.ts'
import { hostedTaskFlowTextByIdSchema } from './record-task-flow-contract.ts'

export function questionFixtureSeedSql(owner: string, project: string, space: string): string {
  return `
      INSERT INTO machine (id,user_id,name,registered_at,last_seen)
        VALUES ('${machineId()}','${owner}','flow-question-proof',now(),now())
        ON CONFLICT (id) DO NOTHING;
      INSERT INTO hub_task
        (id,space_id,project_name,project_id,key,project,title,status,status_category,source,
         first_seen,last_seen,created_at,updated_at)
      VALUES ('${FLOW_QUESTION_TASK}','${space}','lifecycle-project-a','${project}','DEV-FLOW-QUESTION',
        'lifecycle-project-a','Flow question task','active','active','local',now(),now(),now(),now());
  `
}

export function postgresFlowQuestions(
  tenant: Parameters<typeof bindTenant>[1] & { url: string },
): RecordQuestionClient {
  const readQuestions = async (input: QuestionReadInput) => {
    return recordPool(tenant.url).begin(async (tx) => {
      await bindTenant(tx, tenant)
      const { changedAfter: _changedAfter, ...rest } = input
      const page = await readRecordQuestionRows(
        tx,
        rest as Parameters<typeof readRecordQuestionRows>[1],
      )
      // The contract's signed-in identity knows this space by its fixture name.
      return {
        ...page,
        items: page.items.map((row) =>
          row.space_id === tenant.spaceId ? { ...row, space_id: 'space-a' } : row,
        ),
      }
    })
  }
  return {
    readQuestions,
    readMembershipQuestions: readQuestions,
    writeQuestion: (intent, input) => writeRecordQuestion(intent, { ...tenant, ...input }),
  }
}

export function postgresFlowText(
  tenant: Omit<Parameters<typeof readRecordTaskFlowText>[0], 'id'>,
  project: string,
  seed: typeof succeeds,
): HostedFlowTextFixture {
  return {
    spaceId: tenant.spaceId,
    async readTaskFlowText(id) {
      try {
        return hostedTaskFlowTextByIdSchema.parse(await readRecordTaskFlowText({ ...tenant, id }))
      } catch (error) {
        if (error instanceof RecordTaskFlowError) return null
        throw error
      }
    },
    seedLegacyText(pin, text) {
      const flow = newRecordId()
      const stage = newRecordId()
      const space = tenant.spaceId
      const machine = machineId()
      seed(
        'postgres',
        'postgres',
        `INSERT INTO task_flow
           (id,space_id,project_id,state,opening_machine_id,updated_machine_id,revision,created_at,updated_at)
         VALUES ('${flow}','${space}','${project}','open','${machine}','${machine}',1,now(),now());
         INSERT INTO task_flow_stage
           (id,space_id,flow_record_id,project_id,number,workflow,mode,workflow_key,
            workflow_version_id,catalogue_version_id,arguments,active_ordinal,active_slug,state,
            closed_step_notes,total_steps,opened_machine_id,last_advanced_machine_id,revision,created_at,updated_at)
         VALUES ('${stage}','${space}','${flow}','${project}',${text.cursor},'flow-commands','default','',
           '${pin.workflowVersionId}','${pin.catalogueVersionId}','{}',0,'${text.stepSlug}','done',
           '[]',1,'${machine}','${machine}',1,now(),now());
         INSERT INTO workflow_step_text
           (id,space_id,stage_record_id,step_ordinal,step_slug,body,created_at)
         VALUES ('${text.id}','${space}','${stage}',1,'${text.stepSlug}','${text.body}',now());`,
      )
    },
  }
}

export async function expectLifecycleLockWait(tx: SQL, queryText: string) {
  const deadline = performance.now() + 1500
  do {
    await tx`SELECT pg_stat_clear_snapshot()`
    const [status] = await tx`
      SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity WHERE pid <> pg_backend_pid()
          AND wait_event_type='Lock' AND position(${queryText} in query)>0
      ) AS waiting
    `
    if (status.waiting) return
    await Bun.sleep(10)
  } while (performance.now() < deadline)
  throw new Error(`lifecycle writer did not wait for the lock (${queryText})`)
}
