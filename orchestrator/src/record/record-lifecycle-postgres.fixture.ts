import type { SQL } from 'bun'
import { bindTenant } from '../../../shared/record/tenant.ts'
import { FLOW_QUESTION_TASK } from '../workflow/flow-question-contract.fixture.ts'
import { machineId } from './machine-identity.ts'
import type { RecordQuestionClient } from './record-api-client-question.ts'
import { recordPool } from './record-pool.ts'
import type { QuestionReadInput } from './record-question-contract.ts'
import { readRecordQuestionRows } from './record-question-read.ts'
import { writeRecordQuestion } from './record-question-write.ts'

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
