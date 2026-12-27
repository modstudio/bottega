/** Reports hosted lifecycle stage failures for registered projects over a bounded window. */

import { runtimeConfigProject } from '../orchestrator/src/config-store/runtime.ts'
import { lifecycleService } from '../orchestrator/src/lifecycle/lifecycle-service.ts'
import { projects } from '../orchestrator/src/project/project-read.ts'
import { recordApiClient } from '../orchestrator/src/record/record-api-client.ts'
import { registerStandardRuntime } from '../orchestrator/src/runtime/runtime-registration.ts'
import {
  LIFECYCLE_STAGE_FAILURE_WINDOW_DAYS,
  type LifecycleStageFailureCount,
} from '../shared/lifecycle-contract.ts'

export function formatLifecycleStageFailures(
  rows: readonly { project: string; failures: readonly LifecycleStageFailureCount[] }[],
): string[] {
  const lines: string[] = []
  let total = 0
  for (const row of rows)
    for (const failure of row.failures) {
      if (failure.failed <= 0) continue
      lines.push(`${row.project} ${failure.stage}: ${failure.failed}`)
      total += failure.failed
    }
  lines.push(`Total stage failures: ${total}`)
  return lines
}

function optionValue(args: readonly string[], index: number, message: string): string {
  const value = args[index + 1]
  if (!value || value.startsWith('--')) throw new Error(message)
  return value
}

export function parseLifecycleStageFailureOptions(args: readonly string[]): {
  days: number
  project?: string
} {
  let days = 7
  let project: string | undefined
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--days') {
      days = Number(
        optionValue(
          args,
          index,
          `--days requires an integer from 1 through ${LIFECYCLE_STAGE_FAILURE_WINDOW_DAYS}`,
        ),
      )
      index += 1
    } else if (args[index] === '--project') {
      project = optionValue(args, index, '--project requires a name; pass --project <name>')
      index += 1
    } else throw new Error(`unknown argument ${args[index]}`)
  }
  if (!Number.isInteger(days) || days < 1 || days > LIFECYCLE_STAGE_FAILURE_WINDOW_DAYS)
    throw new Error(
      `--days must be an integer from 1 through ${LIFECYCLE_STAGE_FAILURE_WINDOW_DAYS}`,
    )
  return { days, project }
}

async function measureLifecycleStageFailures(
  args: readonly string[],
  now = new Date(),
): Promise<string[]> {
  const selected = parseLifecycleStageFailureOptions(args)
  const registered = projects().filter(
    (project) => project.recordId && (!selected.project || project.name === selected.project),
  )
  if (selected.project && registered.length === 0)
    throw new Error(`project ${selected.project} is not registered with a record id`)
  const since = new Date(now.getTime() - selected.days * 24 * 60 * 60 * 1000).toISOString()
  const service = lifecycleService(recordApiClient())
  const rows = await Promise.all(
    registered.map(async (project) => {
      const config = await runtimeConfigProject({ project: project.name })
      return {
        project: project.name,
        failures: await service.stageFailures(
          { projectId: project.recordId!, since },
          { destinationSpaceId: config.destinationSpaceId },
        ),
      }
    }),
  )
  return formatLifecycleStageFailures(rows)
}

if (import.meta.main) {
  registerStandardRuntime()
  for (const line of await measureLifecycleStageFailures(process.argv.slice(2))) console.log(line)
}
