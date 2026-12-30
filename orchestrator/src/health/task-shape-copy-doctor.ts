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

/** Compared as JSON values, so a project's formatter may lay its copy out its own way. */
function copyCondition(path: string, current: string): string | null {
  let held: string
  try {
    held = canonicalJson(JSON.parse(readFileSync(path, 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'MISSING'
    return 'UNREADABLE'
  }
  return held === current ? null : 'DIFFERS'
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
    const condition = copyCondition(path, current)
    if (!condition) continue
    presentation.log(
      `task shape     ${condition} — ${project.name}: ${path}; run \`${PLATFORM_SLUG} task shape export --out ${path}\`, then commit it in that project`,
    )
    presentation.exitCode(1)
  }
}
