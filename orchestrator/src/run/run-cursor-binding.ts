// concern: run cursor binding
/** Adapts run lifecycle recording to cursor binding without making cursor refusal fail the run. */

import { recordRunWarning } from '../events.ts'
import { bindRecordedRunCursorArguments } from '../workflow/workflow-cursor-binding.ts'

export async function bindRecordedRunCursor(
  runRecordId: string,
  changeId?: string | null,
): Promise<void> {
  try {
    const result = await bindRecordedRunCursorArguments(runRecordId, undefined, undefined, changeId)
    if (result.action === 'refused') recordRunWarning(runRecordId, result.warning)
  } catch (error) {
    recordRunWarning(
      runRecordId,
      `workflow cursor bound to run ${runRecordId} argument binding failed: ${String((error as Error)?.message ?? error)}`,
    )
  }
}
