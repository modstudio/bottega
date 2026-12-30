// concern: task shape copy doctor
/** Reports each project with its own task tracker whose copy of the task shape contract is missing, unreadable or out of date. Reads that one file in its main checkout; writes nothing. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { canonicalJson } from '../../../shared/canonical-json.ts'
import {
  TASK_SHAPE_CONTRACT_FILE,
  taskShapeContractText,
} from '../../../shared/task-shape-contract.ts'
import { projectKeepsOwnTracker } from '../../../shared/trackers.ts'
import type { DoctorReporter } from './doctor-reporter.ts'

type CopyProject = {
  name: string
  path: string
  settings: { tracker?: Parameters<typeof projectKeepsOwnTracker>[0] }
}

/** What reading a copy gave: its text, or the code of the error that stopped the read. */
type HeldCopy = { text: string } | { errorCode: string | undefined }

/** Compared as JSON values, so a project's formatter may lay its copy out its own way. */
export function taskShapeCopyCondition(held: HeldCopy, current: string): string | null {
  if ('errorCode' in held) return held.errorCode === 'ENOENT' ? 'MISSING' : 'UNREADABLE'
  try {
    return canonicalJson(JSON.parse(held.text)) === current ? null : 'DIFFERS'
  } catch {
    return 'UNREADABLE'
  }
}

function readCopy(path: string): HeldCopy {
  try {
    return { text: readFileSync(path, 'utf8') }
  } catch (error) {
    return { errorCode: (error as NodeJS.ErrnoException).code }
  }
}

export function reportTaskShapeCopies(
  projects: readonly CopyProject[],
  presentation: DoctorReporter,
): void {
  const owners = projects.filter((project) => projectKeepsOwnTracker(project.settings.tracker))
  if (!owners.length) return
  const current = canonicalJson(JSON.parse(taskShapeContractText()))
  for (const project of owners) {
    const path = join(project.path, TASK_SHAPE_CONTRACT_FILE)
    const condition = taskShapeCopyCondition(readCopy(path), current)
    if (!condition) continue
    presentation.log(
      `task shape     ${condition} — ${project.name}: ${path}; run \`${PLATFORM_SLUG} task shape export --out ${path}\`, then commit it in that project`,
    )
    presentation.exitCode(1)
  }
}
