// concern: task-shape-judge-command
/** Binds the task shape judge to the project register, the override pass and the write refusal count. */
import { trackerSettingsShape } from '../../shared/trackers.ts'
import { countWriteRefusal } from './database/db.ts'
import { projects } from './project/project-read.ts'
import { passRefusal } from './refusal-override/refusal-override-pass.ts'
import { overrideRemedy } from './refusal-override/refusal-override-policy.ts'
import { judgeTaskWrite, type TaskShapeJudgment } from './task-shape-judge.ts'

/** The registered project's declared exempt teams; none when they cannot be read. */
function exemptTeams(server: string): readonly string[] {
  try {
    const project = projects().find((p) => (p.settings.mcpServer ?? p.name) === server)
    const declared = trackerSettingsShape.shapeExemptTeams.safeParse(
      project?.settings.tracker?.shapeExemptTeams,
    )
    if (declared.success) return declared.data ?? []
    throw declared.error
  } catch (error) {
    console.error(
      `exempt team lookup failed: ${error instanceof Error ? error.message : String(error)}`,
    )
    return []
  }
}

export function taskShapeJudgeCommand(text: string): TaskShapeJudgment {
  return judgeTaskWrite(JSON.parse(text), {
    exemptTeams,
    pass(code, subject) {
      try {
        return passRefusal(code, subject)
      } catch (error) {
        // A lookup that cannot run counts as no override.
        console.error(
          `override lookup failed: ${error instanceof Error ? error.message : String(error)}`,
        )
        return false
      }
    },
    remedy: overrideRemedy,
    count: countWriteRefusal,
  })
}
