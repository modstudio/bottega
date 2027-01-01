// concern: local workflow lifecycle moves
import type { Database } from 'bun:sqlite'
import type { LifecycleFlowAssign } from '../../../shared/lifecycle-contract.ts'
import {
  LIFECYCLE_OBLIGATIONS_PAGE_LIMIT,
  LIFECYCLE_STEP_TEXTS_PAGE_LIMIT,
} from '../../../shared/record-paging-contract.ts'
import type { RecordLifecycleClient } from './record-api-client-lifecycle.ts'
import { pageRecordItems } from './record-cursor.ts'
import { convertPlanStatements } from './record-lifecycle-conversion.ts'
import { lifecycleConversionInput } from './record-lifecycle-conversion-input.ts'
import { lifecycleInput as schema } from './record-lifecycle-input.ts'
import {
  localLifecycleId,
  localLifecycleRefusal,
  parseLifecycleInput,
  writeLocalLifecycle,
} from './record-lifecycle-local-support.ts'
import { obligationStatements, textStatements } from './record-lifecycle-move-read.ts'
import { type MoveRow, type MoveStatements, moveSql } from './record-lifecycle-move-sql.ts'
import { moveFlowStatements } from './record-lifecycle-move-write.ts'
import { lifecycleInvalid as invalid, LifecycleMoveRefusal } from './record-lifecycle-refusal.ts'

function run<T>(database: Database, statements: MoveStatements<T>): T {
  let step = statements.next()
  while (!step.done) {
    const query = step.value
    const values = query.values.map((value) => (typeof value === 'boolean' ? Number(value) : value))
    step = statements.next(
      database.query<MoveRow, typeof values>(moveSql(query, true)).all(...values),
    )
  }
  return step.value
}

export function moveAssignedLocalFlow(database: Database, input: LifecycleFlowAssign, now: string) {
  const { id, session, epoch, move } = input
  return run(
    database,
    moveFlowStatements(id, { ...move, session, epoch }, { sqlite: true }, now, true),
  )
}

export function localLifecycleMoves(
  database: Database,
): Pick<
  RecordLifecycleClient,
  | 'convertLifecyclePlan'
  | 'moveLifecycleFlow'
  | 'listLifecycleObligations'
  | 'listLifecycleStepTexts'
> {
  return {
    async convertLifecyclePlan(body) {
      const input = lifecycleConversionInput.parse(body)
      const statements = (now: string) =>
        convertPlanStatements(input, { sqlite: true, spaceId: '' }, now)
      return input.apply
        ? writeLocalLifecycle(database, (now) => run(database, statements(now)))
        : run(database, statements(new Date().toISOString()))
    },
    async moveLifecycleFlow(id, body) {
      const changeId = localLifecycleId(id, invalid.move)
      const input = parseLifecycleInput(schema.move, body, invalid.move)
      try {
        return writeLocalLifecycle(database, (now) =>
          run(database, moveFlowStatements(changeId, input, { sqlite: true }, now)),
        )
      } catch (error) {
        if (error instanceof LifecycleMoveRefusal) return localLifecycleRefusal(error.response)
        throw error
      }
    },
    async listLifecycleObligations(input) {
      const changeId = localLifecycleId(input.changeId, invalid.obligations)
      const query = parseLifecycleInput(
        schema.obligations,
        { after: input.after, limit: LIFECYCLE_OBLIGATIONS_PAGE_LIMIT },
        invalid.obligations,
      )
      return pageRecordItems(
        run(database, obligationStatements({ ...query, changeId }, true)),
        query.limit,
        (row) => row.id,
        false,
        (row) => row,
      )
    },
    async listLifecycleStepTexts(input) {
      const changeId = localLifecycleId(input.changeId, invalid.stepTexts)
      const query = parseLifecycleInput(
        schema.stepTexts,
        { after: input.after, limit: LIFECYCLE_STEP_TEXTS_PAGE_LIMIT },
        invalid.stepTexts,
      )
      return pageRecordItems(
        run(database, textStatements({ ...query, changeId }, true)),
        query.limit,
        (row) => row.id,
        false,
        (row) => row,
      )
    },
  }
}
