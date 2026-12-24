// concern: task-shape-judge-command
/** Binds the task shape judge to the override pass and the write refusal count. */
import { writeRefusalRow } from '../../shared/write-refusal-key.ts'
import { tryWriteContention } from './database/db.ts'
import { passRefusal } from './refusal-override/refusal-override-pass.ts'
import { overrideRemedy } from './refusal-override/refusal-override-policy.ts'
import { judgeTaskWrite, type TaskShapeJudgment } from './task-shape-judge.ts'

export function taskShapeJudgeCommand(text: string): TaskShapeJudgment {
  return judgeTaskWrite(JSON.parse(text), {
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
    count: (code) => tryWriteContention(writeRefusalRow(code), { busyTimeoutMs: 0 }),
  })
}
