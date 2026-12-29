// concern: workflows
/** Prepares a CLI workflow write against the explicitly selected catalogue. */
import { writableDb } from '../database/db.ts'
import { pullWorkflowCatalogue } from '../record/record-cache-workflow.ts'
import { explicitCommandSpace, requiredHostedCommandSpace } from '../record/record-command-space.ts'

export async function workflowWriteSpace(requiredFor?: string): Promise<string | undefined> {
  const space = await explicitCommandSpace()
  if (!space) return requiredFor ? requiredHostedCommandSpace(requiredFor) : undefined
  const { completedSpaces } = await pullWorkflowCatalogue(writableDb(), [space.spaceId])
  if (!completedSpaces.has(space.spaceId))
    throw new Error(
      `could not load the workflow catalogue in space ${space.slug}: a hosted row refers to a missing parent`,
    )
  return space.spaceId
}
