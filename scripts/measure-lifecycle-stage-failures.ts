/** Reports hosted lifecycle stage failures for registered projects over a bounded window. */

import { runtimeConfigProject } from '../orchestrator/src/config-store/runtime.ts'
import { lifecycleService } from '../orchestrator/src/lifecycle/lifecycle-service.ts'
import { projects } from '../orchestrator/src/project/project-read.ts'
import { recordApiClient } from '../orchestrator/src/record/record-api-client.ts'
import type { LifecycleStageFailureCount } from '../orchestrator/src/record/record-lifecycle.ts'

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

function options(args: readonly string[]): { days: number; project?: string } {
  let days = 7
  let project: string | undefined
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--days') days = Number(args[++index])
    else if (args[index] === '--project') project = args[++index]
    else throw new Error(`unknown argument ${args[index]}`)
  }
  if (!Number.isInteger(days) || days < 1 || days > 90)
    throw new Error('--days must be an integer from 1 through 90')
  if (project === '') throw new Error('--project requires a name')
  return { days, project }
}

async function measureLifecycleStageFailures(
  args: readonly string[],
  now = new Date(),
): Promise<string[]> {
  const selected = options(args)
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
      if (!config.id) return { project: project.name, failures: [] }
      return {
        project: project.name,
        failures: await service.stageFailures(
          { projectId: config.id, since },
          { destinationSpaceId: config.destinationSpaceId },
        ),
      }
    }),
  )
  return formatLifecycleStageFailures(rows)
}

if (import.meta.main)
  for (const line of await measureLifecycleStageFailures(process.argv.slice(2))) console.log(line)
