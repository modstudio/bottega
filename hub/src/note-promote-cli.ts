import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { credentials, Mcp, trackerCredentialRefusal } from './mcp.ts'
import { promoteNote, promotionTaskInput } from './note.ts'
import type { NoteClientOptions } from './note-client.ts'
import { promotionTitleRefusal, requiredPromotionTitle } from './note-promotion-body.ts'
import { getNote } from './note-read.ts'
import { projects } from './projects.ts'
import {
  createAdvertisedTrackerTaskKey,
  taskCreationDestination,
  trackerTaskInput,
} from './tracker-new.ts'

export type PromotionFlags = {
  task?: string
  taskFlagPresent: boolean
  title?: string
  titleFlagPresent: boolean
}

type PromotionTarget = { taskKey: string; title: undefined } | { taskKey: undefined; title: string }

function promotionTaskKey(value: string | undefined, present: boolean): string | undefined {
  if (!present) return undefined
  if (!value?.trim())
    throw new Error(
      `--task requires a task key: ${PLATFORM_SLUG} note promote <LABEL|UUID|NUMBER> --task <KEY>`,
    )
  return value
}

/**
 * `--title` names the task a promotion creates, so it is required exactly when `--task` links no
 * existing one; the two flags answer the same question and are refused together.
 */
export function promotionFlags(input: PromotionFlags): PromotionTarget {
  const taskKey = promotionTaskKey(input.task, input.taskFlagPresent)
  if (taskKey === undefined) {
    if (!input.titleFlagPresent) throw new Error(promotionTitleRefusal('<LABEL>'))
    return {
      taskKey: undefined,
      title: requiredPromotionTitle(input.title, promotionTitleRefusal('<LABEL>')),
    }
  }
  if (input.titleFlagPresent)
    throw new Error(
      `--title names the task a promotion creates, but --task links the existing one: ${PLATFORM_SLUG} note promote <LABEL|UUID|NUMBER> --task ${taskKey}`,
    )
  return { taskKey, title: undefined }
}

export async function promoteNoteCommand(
  id: string,
  flags: PromotionFlags,
  hosted?: NoteClientOptions,
) {
  const target = promotionFlags(flags)
  const note = await getNote(id, hosted)
  const project = projects().find((candidate) => candidate.name === note.project)
  if (!project) throw new Error(`unknown project '${note.project}'`)
  let existingTaskKey = target.taskKey
  let created = false
  if (target.taskKey === undefined && taskCreationDestination(project) === 'tracker') {
    const tracker = project.settings.tracker
    if (!tracker) throw new Error(`project ${project.name} has no usable tracker configured`)
    const auth = await credentials(project.name)
    if (!auth) throw new Error(await trackerCredentialRefusal(project.name))
    const client = new Mcp(auth.url, auth.token)
    try {
      await client.initialize()
      existingTaskKey = await createAdvertisedTrackerTaskKey(
        client,
        project,
        trackerTaskInput(project, promotionTaskInput(note, target.title)),
      )
      created = true
    } finally {
      await client.close()
    }
  }
  try {
    return await promoteNote(id, { existingTaskKey, title: target.title, hosted })
  } catch (error) {
    if (!created) throw error
    throw new Error(
      `tracker task ${existingTaskKey} was created, but note promotion failed: ${(error as Error).message}. Finish with: ${PLATFORM_SLUG} note promote ${note.label} --task ${existingTaskKey}`,
    )
  }
}
