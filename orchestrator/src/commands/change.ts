// concern: change-command
/** Registers and presents the hosted lifecycle change inspection command. */

import type { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { LIFECYCLE_LEASE_MAX_SECONDS } from '../../../shared/lifecycle-contract.ts'
import { LIFECYCLE_STAGES } from '../../../shared/lifecycle-stages.ts'
import { hasRecordIdShape } from '../../../shared/record-id.ts'
import { projectRecordIdentityRefusal, runtimeConfigProject } from '../config-store/runtime.ts'
import { nowIso, sessionId } from '../database/db.ts'
import {
  checkChangeSelection,
  checkedChangeProject,
  checkedChangeTaskProject,
  refuseLocalSpace,
  resolveChangeById,
} from '../lifecycle/change-command-space.ts'
import { changeLabel } from '../lifecycle/change-label.ts'
import { resumeChange } from '../lifecycle/change-resume.ts'
import { lifecycleLeaseHeldRefusal } from '../lifecycle/lifecycle-lease-refusal.ts'
import { type LifecycleShowResult, lifecycleService } from '../lifecycle/lifecycle-service.ts'
import { projectAt, projectByName, projects } from '../project/projects.ts'
import {
  LOCAL_LIFECYCLE_DESTINATION,
  lifecycleProjectClient,
  selectLifecycleClient,
} from '../record/lifecycle-client-selection.ts'
import { machineId } from '../record/machine-identity.ts'
import { LifecycleLeaseHeldError } from '../record/record-api-client-lifecycle.ts'
import { rebindChangeWorkflowCursor } from '../workflow/workflow-change-resume.ts'
import { workflowCursorReference } from '../workflow/workflow-cursor-format.ts'
import { log } from './support.ts'

type ChangeShowPorts = {
  project(name: string): ReturnType<typeof runtimeConfigProject>
  service: ReturnType<typeof lifecycleService>
  present(value: string): void
}

function flowLabel(number: number | null, kind: string | null): string {
  return [number == null ? null : `flow ${number}`, kind].filter(Boolean).join(' ')
}

type ChangeListOptions = {
  project?: string
  failedAfterLand?: boolean
  after?: string
  json?: boolean
}

type ChangeListPorts = ChangeShowPorts & {
  currentProject(): string | null
  registeredProject(name: string): boolean
}

function emptyChangeListMessage(options: ChangeListOptions, projectName: string): string {
  if (options.failedAfterLand) return `No change failed after landing for ${projectName}.`
  if (options.after) return `No more changes are recorded for ${projectName}.`
  return `No changes are recorded for ${projectName}.`
}

export async function listChanges(
  options: ChangeListOptions,
  ports: ChangeListPorts,
): Promise<void> {
  const projectName = options.project ?? ports.currentProject()
  if (!projectName)
    throw new Error(
      `the current directory is not inside a registered project; pass --project <name> or run ${PLATFORM_SLUG} project add <path> and retry`,
    )
  if (!ports.registeredProject(projectName))
    throw new Error(
      `no project ${projectName}; run ${PLATFORM_SLUG} project list to choose a registered project and retry`,
    )
  const selected = await checkedChangeProject(() => projectByName(projectName))
  const project = selected ?? (await ports.project(projectName))
  if (!project.id) throw new Error(projectRecordIdentityRefusal(projectName))
  const destination = { destinationSpaceId: project.destinationSpaceId }
  const page = await ports.service.listWithForwardFailures(
    {
      projectId: project.id,
      after: options.after,
      failedAfterLand: options.failedAfterLand,
    },
    destination,
  )
  const rows = page.items
  const optionWords = [
    `${PLATFORM_SLUG} change list --project ${projectName}`,
    options.failedAfterLand ? '--failed-after-land' : null,
  ].filter(Boolean)
  const nextCommand = page.nextCursor
    ? `${optionWords.join(' ')} --after ${page.nextCursor}${options.json ? ' --json' : ''}`
    : null
  if (options.json) {
    ports.present(
      JSON.stringify({ changes: rows, nextCursor: page.nextCursor, nextCommand }, null, 2),
    )
    return
  }
  if (rows.length === 0) ports.present(emptyChangeListMessage(options, projectName))
  for (const row of rows) {
    const failed = row.failedForwardStages
      .map(
        (stage) =>
          `${stage.stage} (error: ${stage.error ?? 'none'}; remedy: ${stage.remedy ?? 'none'})`,
      )
      .join(', ')
    ports.present(
      `${[row.id, row.taskKey ?? 'no task', flowLabel(row.number, row.kind)].filter(Boolean).join(' ')}; current stage: ${row.currentStage ?? 'none'}; outcome: ${row.outcome ?? 'none'}; failed forward stages: ${failed || 'none'}`,
    )
  }
  if (nextCommand) ports.present(`More changes remain; run: ${nextCommand}`)
}

function changeView(
  change: NonNullable<LifecycleShowResult>['change'],
  latest: NonNullable<LifecycleShowResult>['attempts'],
  resources: NonNullable<LifecycleShowResult>['resources'],
) {
  return {
    projectId: change.projectId,
    key: change.taskKey,
    number: change.number,
    kind: change.kind,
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
    resources: resources.map((resource) => ({
      kind: resource.kind,
      path: resource.path,
      branch: resource.branch,
      desired: resource.desired,
      observed: resource.observed,
      observedAt: resource.observedAt,
      machine: resource.machine,
    })),
  }
}

async function showChange(
  selector: string,
  options: { attempt?: string; json?: boolean },
  ports: ChangeShowPorts,
): Promise<void> {
  const requested = options.attempt === undefined ? null : Number(options.attempt)
  if (requested !== null && (!Number.isInteger(requested) || requested < 1))
    throw new Error('--attempt must be a positive integer')
  if (hasRecordIdShape(selector)) {
    await showChangeById(selector, requested, options, ports)
    return
  }
  const selected = await checkedChangeTaskProject(selector)
  const projectName = selected?.name ?? projectAt(process.cwd())?.name
  if (!projectName)
    throw new Error(
      `the current directory is not inside a registered project; run ${PLATFORM_SLUG} project add <path> and retry`,
    )
  const project = selected ?? (await ports.project(projectName))
  if (!project.id) throw new Error(projectRecordIdentityRefusal(projectName))
  const result = await ports.service.show(
    { projectId: project.id, taskKey: selector, attempt: requested },
    { destinationSpaceId: project.destinationSpaceId },
  )
  if (!result) {
    ports.present(
      options.json
        ? JSON.stringify({
            recorded: false,
            project: projectName,
            taskKey: selector,
            attempt: requested,
          })
        : `No change is recorded for ${selector}${requested ? ` attempt ${requested}` : ''}.`,
    )
    return
  }
  presentChange(result, options, ports)
}

async function showChangeById(
  selector: string,
  requested: number | null,
  options: { json?: boolean },
  ports: ChangeShowPorts,
): Promise<void> {
  const { change, destination } = await resolveChangeById(selector)
  if (requested !== null && change.attempt !== requested)
    throw new Error(
      `${change.taskKey === null ? changeLabel(change) : `change ${selector}`} is attempt ${change.attempt}, not attempt ${requested}`,
    )
  const result = await ports.service.showRecordedChange(change, destination)
  presentChange(result, options, ports)
}

function presentChange(
  result: NonNullable<LifecycleShowResult>,
  options: { json?: boolean },
  ports: ChangeShowPorts,
) {
  const view = changeView(result.change, result.attempts, result.resources)
  if (options.json) {
    ports.present(JSON.stringify(view, null, 2))
    return
  }
  const lines = [
    `${view.key ?? 'no task'} attempt ${view.attempt} (${view.mode}) ${flowLabel(view.number, view.kind)}`.trim(),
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
    ...view.resources.map(
      (resource) =>
        `resource ${resource.kind}: ${resource.path ?? '-'}; branch: ${resource.branch ?? '-'}; desired: ${resource.desired}; observed: ${resource.observed}${resource.observedAt ? ` at ${resource.observedAt}` : ''}; machine: ${resource.machine}`,
    ),
  ]
  ports.present(lines.join('\n'))
}

async function resumeChangeCommand(taskKey: string): Promise<string> {
  const selected = await checkedChangeTaskProject(taskKey)
  const projectName = selected?.name ?? projectAt(process.cwd())?.name
  if (!projectName)
    throw new Error(
      `the current directory is not inside a registered project; run ${PLATFORM_SLUG} project add <path> and retry`,
    )
  const project = projectByName(projectName)
  if (!project?.recordId) throw new Error(projectRecordIdentityRefusal(projectName))
  const store = await lifecycleProjectClient(project, {
    hostedDestination: async () =>
      (selected ?? (await runtimeConfigProject({ project: projectName }))).destinationSpaceId,
  })
  const session = sessionId()
  if (!session) throw new Error('change resume requires an active session identity')
  try {
    const result = await resumeChange({
      projectId: project.recordId,
      taskKey,
      session,
      machine: machineId(),
      ttlSeconds: LIFECYCLE_LEASE_MAX_SECONDS,
      now: nowIso(),
      destination: store.destination,
      lifecycle: lifecycleService(store.client),
      rebind: (changeId) =>
        rebindChangeWorkflowCursor({
          project: projectName,
          changeId,
          session,
          taskFlowClient: store.local ? undefined : store.client,
        }),
    })
    const lines = [
      `resumed ${taskKey} change ${result.changeId} at epoch ${result.epoch}; lease until ${result.leaseUntil}`,
      `next lifecycle action: ${result.action.action}${result.actionStage ? ` ${result.actionStage}` : ''}`,
      result.cursor
        ? `cursor ${result.cursor.cursor}: step ${result.cursor.step}; lifecycle stage ${result.cursor.lifecycleStage ?? 'none'}`
        : 'no open workflow cursor is bound to this change',
    ]
    if (result.stageMismatch)
      lines.push(
        `cursor lifecycle stage does not match ${result.actionStage}; run ${PLATFORM_SLUG} workflow repin${workflowCursorReference(result.cursor!.cursor, projectName).cli} --reason "align with resumed change"`,
      )
    return lines.join('\n')
  } catch (error) {
    if (error instanceof LifecycleLeaseHeldError) throw lifecycleLeaseHeldRefusal(taskKey, error)
    throw error
  }
}

async function changeInspectionPorts(): Promise<ChangeShowPorts> {
  const { local, client } = selectLifecycleClient()
  refuseLocalSpace()
  return {
    project: async (name) =>
      local
        ? { id: projectByName(name)?.recordId ?? null, spaceId: '', ...LOCAL_LIFECYCLE_DESTINATION }
        : runtimeConfigProject({ project: name }),
    service: lifecycleService(client),
    present: log,
  }
}

async function closeChangeCommand(key: string | undefined, options: { dryRun?: boolean }) {
  const changeId = key && hasRecordIdShape(key) ? key : undefined
  if (!changeId) await checkChangeSelection('close', key)
  const selected = changeId ? await resolveChangeById(changeId) : undefined
  const project =
    selected && projects().find(({ recordId }) => recordId === selected.change.projectId)
  if (selected && !project) throw new Error(projectRecordIdentityRefusal(selected.change.projectId))
  const { closeFinishedChanges } = await import('../workflow/workflow-change-close.ts')
  const counts = await closeFinishedChanges({
    taskKey: changeId ? undefined : key?.toUpperCase(),
    changeId,
    project: project?.name,
    dryRun: options.dryRun,
    print: log,
  })
  log(
    `done ${counts.done}, abandoned ${counts.abandoned}, keep ${counts.keep}, failed ${counts.failed}`,
  )
  if (counts.failed) process.exitCode = 1
}

export function registerChangeCommands(program: Command): void {
  const change = program.command('change').description('inspect lifecycle changes')
  change
    .command('close [task-key-or-change-id]')
    .description('close finished changes, including landed work, once their resources are gone')
    .option('--dry-run', 'report each decision without taking a lease or writing')
    .allowExcessArguments(false)
    .addHelpText(
      'after',
      `\nUse this after workflow cleanup or branch disposal, or to account for stranded changes. Release remaining resources with ${PLATFORM_SLUG} change reconcile on the owning machine. Land outstanding branch work or dispose of the branch with ${PLATFORM_SLUG} tree branch dispose. Finish any named run or cursor and wait for another session’s lease to clear. Landed work counts as finish evidence once any release, update or close stage that started is done. When finish evidence is missing, complete the workflow or record the task or branch disposition. If the record cannot be read, run ${PLATFORM_SLUG} record doctor and retry from an attributed session.\n\nExample\n  ${PLATFORM_SLUG} change close DEV-3084 --dry-run`,
    )
    .action(closeChangeCommand)
  change
    .command('list')
    .description('list one bounded page of lifecycle changes')
    .option('--project <name>', "list this registered project's changes")
    .option('--failed-after-land', 'list only changes whose latest forward-stage attempt failed')
    .option('--after <change-id>', 'start after this change id')
    .option('--json', 'write the page as JSON')
    .allowExcessArguments(false)
    .addHelpText(
      'after',
      `\nUse this to find lifecycle changes, especially post-landing work that needs a remedy. It uses the local store on a local-only install and the hosted record on a hosted install. It reads one bounded page; when more rows exist it prints the exact command for the next page. It refuses when the current directory is not inside a registered project; pass \`--project <name>\` or run \`${PLATFORM_SLUG} project add <path>\`. It refuses an unknown project; run \`${PLATFORM_SLUG} project list\`. On a hosted install it refuses a project without a hosted record identity; run \`${PLATFORM_SLUG} project push\`. It refuses an unreachable hosted record; run \`${PLATFORM_SLUG} record doctor\` and retry.\n\nExample:\n  ${PLATFORM_SLUG} change list --failed-after-land`,
    )
    .action(async (options) =>
      listChanges(options, {
        ...(await changeInspectionPorts()),
        currentProject: () => projectAt(process.cwd())?.name ?? null,
        registeredProject: (name) => Boolean(projectByName(name)),
      }),
    )
  change
    .command('resume <task-key>')
    .description('take a change lease and rebind its open workflow cursor')
    .allowExcessArguments(false)
    .addHelpText(
      'after',
      `\nUse this when continuing a change in a new session. It takes or renews the fenced lease, rebinds the open cursor without moving it, and prints both the cursor and lifecycle positions. It refuses while another session's lease is live; wait for the printed expiry or message the named holder through the board. It refuses without an active session or reachable hosted record; establish the session or run \`${PLATFORM_SLUG} record doctor\` and retry.\n\nExample:\n  ${PLATFORM_SLUG} change resume DEV-3011`,
    )
    .action(async (taskKey) => log(await resumeChangeCommand(taskKey)))
  change
    .command('reconcile [task-key-or-change-id]')
    .description("reconcile this machine's change trees")
    .allowExcessArguments(false)
    .addHelpText(
      'after',
      `\nRun one release pass over this machine's change trees, or over one change when a task key or change id is given. It prints one line per change (released, keep or stop, with the reason and remedy) and a summary. A keep is a pending release, not a failure, and exits zero; a remedy that names this verb means run it again once the named holder is gone. It exits nonzero when any change stopped, such as a tree whose lock names an unknown owner; run \`${PLATFORM_SLUG} change show <task-key>\` to see that change. It refuses without a session identity or a reachable hosted record; run \`${PLATFORM_SLUG} record doctor\` and retry.\n\nExample:\n  ${PLATFORM_SLUG} change reconcile DEV-2909`,
    )
    .action(async (selector) => {
      await checkChangeSelection('reconcile', selector)
      const { reconcileMachineChangeTrees } = await import('../close/change-tree-release.ts')
      const { formatReconcilePass } = await import('../lifecycle/reconciler.ts')
      const result = await reconcileMachineChangeTrees(selector)
      for (const line of formatReconcilePass(result)) log(line)
      if (result.reports.some((report) => report.kind === 'stop')) process.exitCode = 1
    })
  change
    .command('show <task-key-or-change-id>')
    .description('show one lifecycle change and the latest attempt for every stage')
    .option('--attempt <number>', 'show this task change attempt instead of the latest')
    .option('--json', 'write the change as JSON')
    .addHelpText(
      'after',
      `\nUse this after a lifecycle conflict or from another machine. It uses the local store on a local-only install. If the configured hosted record cannot be reached, run \`${PLATFORM_SLUG} record doctor\` and retry.\n\nExample:\n  ${PLATFORM_SLUG} change show DEV-2906`,
    )
    .action(async (taskKey, options) => showChange(taskKey, options, await changeInspectionPorts()))
}

/** Register `tree reclaim`, the owner-checked forced release of one change tree. */
export function registerTreeReclaimCommand(tree: Command): void {
  tree
    .command('reclaim <change>')
    .description('archive and forcibly reclaim one owner-checked change tree')
    .allowExcessArguments(false)
    .addHelpText(
      'after',
      `\nUse this only when \`${PLATFORM_SLUG} change reconcile\` keeps a change tree for unique work you have decided to give up, or when a plain removal keeps failing. It removes the tree by force and finishes the teardown. A branch with unlanded commits is archived and kept, never deleted, and the command prints the kept branch, its unlanded commit count and the archive ref. It refuses a tree owned by another machine (run it on that machine) and a tree with a live claim (wait for the named holder to exit).\n\nExample:\n  ${PLATFORM_SLUG} tree reclaim DEV-2909`,
    )
    .action(async (change) => {
      const { name, message } = await (
        await import('../close/change-tree-release.ts')
      ).reclaimMachineChangeTree(change)
      log(`reclaimed the tree of ${name}`)
      if (message) log(message)
    })
}
