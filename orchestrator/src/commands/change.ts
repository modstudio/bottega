// concern: change-command
/** Registers and presents the hosted lifecycle change inspection command. */

import type { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { LIFECYCLE_STAGES } from '../../../shared/lifecycle-stages.ts'
import { runtimeConfigProject } from '../config-store/runtime.ts'
import { lifecycleService } from '../lifecycle/lifecycle-service.ts'
import { projectAt } from '../project/projects.ts'
import { recordApiClient } from '../record/record-api-client.ts'
import type { LifecycleAttemptRecord, LifecycleChangeRecord } from '../record/record-lifecycle.ts'
import { log } from './support.ts'

type ChangeShowPorts = {
  project(name: string): ReturnType<typeof runtimeConfigProject>
  service: ReturnType<typeof lifecycleService>
  present(value: string): void
}

function latestByStage(attempts: readonly LifecycleAttemptRecord[]) {
  const latest = new Map<string, LifecycleAttemptRecord>()
  for (const attempt of attempts) {
    const prior = latest.get(attempt.stage)
    if (!prior || attempt.attempt > prior.attempt) latest.set(attempt.stage, attempt)
  }
  return latest
}

function changeView(change: LifecycleChangeRecord, attempts: readonly LifecycleAttemptRecord[]) {
  const latest = latestByStage(attempts)
  return {
    projectId: change.projectId,
    key: change.taskKey,
    attempt: change.attempt,
    mode: change.mode,
    currentStage: change.currentStage,
    outcome: change.outcome,
    owner: change.ownerSession
      ? { session: change.ownerSession, machine: change.ownerMachine }
      : null,
    leaseUntil: change.leaseUntil,
    epoch: change.epoch,
    stages: LIFECYCLE_STAGES.map((stage) => {
      const value = latest.get(stage)
      return {
        stage,
        status: value?.status ?? null,
        error: value?.error ?? null,
        remedy: value?.remedy ?? null,
      }
    }),
  }
}

async function showChange(
  taskKey: string,
  options: { attempt?: string; json?: boolean },
  ports: ChangeShowPorts,
): Promise<void> {
  const projectName = projectAt(process.cwd())?.name
  if (!projectName) throw new Error('the current directory is not inside a registered project')
  const project = await ports.project(projectName)
  if (!project.id) throw new Error(`registered project ${projectName} has no hosted project id`)
  const destination = { destinationSpaceId: project.destinationSpaceId }
  const page = await ports.service.list({ projectId: project.id, taskKey, limit: 100 }, destination)
  const requested = options.attempt === undefined ? null : Number(options.attempt)
  if (requested !== null && (!Number.isInteger(requested) || requested < 1))
    throw new Error('--attempt must be a positive integer')
  const change = requested
    ? page.items.find((item) => item.attempt === requested)
    : page.items.reduce<LifecycleChangeRecord | undefined>(
        (latest, item) => (!latest || item.attempt > latest.attempt ? item : latest),
        undefined,
      )
  if (!change) {
    ports.present(
      options.json
        ? JSON.stringify({ recorded: false, project: projectName, taskKey, attempt: requested })
        : `No change is recorded for ${taskKey}${requested ? ` attempt ${requested}` : ''}.`,
    )
    return
  }
  const attempts = await ports.service.attempts({ changeId: change.id, limit: 100 }, destination)
  const view = changeView(change, attempts.items)
  if (options.json) {
    ports.present(JSON.stringify(view, null, 2))
    return
  }
  const lines = [
    `${view.key} attempt ${view.attempt} (${view.mode})`,
    `project: ${view.projectId}`,
    `current stage: ${view.currentStage ?? 'none'}`,
    `outcome: ${view.outcome ?? 'none'}`,
    `owner: ${view.owner ? `${view.owner.session} on ${view.owner.machine ?? 'unknown machine'}` : 'none'}`,
    `lease until: ${view.leaseUntil ?? 'none'}`,
    `epoch: ${view.epoch}`,
    ...view.stages.map(
      (stage) =>
        `${stage.stage}: ${stage.status ?? 'not started'}${stage.error ? `; error: ${stage.error}` : ''}${stage.remedy ? `; remedy: ${stage.remedy}` : ''}`,
    ),
  ]
  ports.present(lines.join('\n'))
}

export function registerChangeCommands(program: Command): void {
  const service = lifecycleService(recordApiClient())
  const change = program.command('change').description('inspect hosted lifecycle changes')
  change
    .command('show <task-key>')
    .description('show one hosted lifecycle change and the latest attempt for every stage')
    .option('--attempt <number>', 'show this task change attempt instead of the latest')
    .option('--json', 'write the change as JSON')
    .addHelpText(
      'after',
      `\nUse this after a lifecycle conflict or from another machine. It refuses only when the hosted record cannot be reached; run \`${PLATFORM_SLUG} record doctor\` and retry.\n\nExample:\n  ${PLATFORM_SLUG} change show DEV-2906`,
    )
    .action((taskKey, options) =>
      showChange(taskKey, options, {
        project: (name) => runtimeConfigProject({ project: name }),
        service,
        present: log,
      }),
    )
}
