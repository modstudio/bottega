// concern: hosted workflow lifecycle moves
import type { SQL } from 'bun'
import type {
  LifecycleFlowAssign,
  LifecycleFlowMove,
  LifecycleTenant,
} from '../../../shared/lifecycle-contract.ts'
import { bindTenant } from '../../../shared/record/tenant.ts'
import { convertPlanStatements } from './record-lifecycle-conversion.ts'
import type { LifecycleConversion } from './record-lifecycle-conversion-input.ts'
import {
  type LifecycleMovePage,
  obligationStatements,
  textStatements,
} from './record-lifecycle-move-read.ts'
import { type MoveRow, type MoveStatements, moveSql } from './record-lifecycle-move-sql.ts'
import { moveFlowStatements } from './record-lifecycle-move-write.ts'
import { recordPool } from './record-pool.ts'
import { lockTaskWorkflow } from './record-task-flow-reservation.ts'

async function run<T>(tx: SQL, statements: MoveStatements<T>): Promise<T> {
  let step = statements.next()
  while (!step.done) {
    const query = step.value
    step = statements.next((await tx.unsafe(moveSql(query, false), query.values)) as MoveRow[])
  }
  return step.value
}

async function tenant<T>(input: LifecycleTenant, statements: MoveStatements<T>) {
  return recordPool(input.url).begin(async (tx) => {
    await bindTenant(tx, input)
    return run(tx, statements)
  })
}

export function convertLifecyclePlan(input: LifecycleTenant & LifecycleConversion) {
  return recordPool(input.url).begin(async (tx) => {
    await bindTenant(tx, input)
    if (input.apply) await lockTaskWorkflow(tx, input.projectId, input.taskKey)
    return run(
      tx,
      convertPlanStatements(
        input,
        { sqlite: false, spaceId: input.spaceId },
        new Date().toISOString(),
      ),
    )
  })
}

export function moveLifecycleFlow(input: LifecycleTenant & LifecycleFlowMove & { id: string }) {
  return tenant(
    input,
    moveFlowStatements(input.id, input, { sqlite: false, spaceId: input.spaceId }),
  )
}

export function moveAssignedLifecycleFlow(tx: SQL, input: LifecycleTenant & LifecycleFlowAssign) {
  const { id, session, epoch, spaceId, move } = input
  return run(
    tx,
    moveFlowStatements(
      id,
      { ...move, session, epoch },
      { sqlite: false, spaceId },
      undefined,
      true,
    ),
  )
}

export function listLifecycleObligations(input: LifecycleTenant & LifecycleMovePage) {
  return tenant(input, obligationStatements(input, false, input.spaceId))
}

export function listLifecycleStepTexts(input: LifecycleTenant & LifecycleMovePage) {
  return tenant(input, textStatements(input, false, input.spaceId))
}
