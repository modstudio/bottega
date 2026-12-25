// concern: run task linking
/** Derives durable run task and project references from facts already recorded on the run. */

import type { Database } from 'bun:sqlite'
import { db, writableDb, writeTransaction } from '../database/db.ts'
import { type Project, projectForTaskKey, projects } from '../project/projects.ts'
import { machineId } from '../record/machine-identity.ts'
import type { RecordTaskFlowClient } from '../record/record-api-client-task-flow.ts'
import { type ProjectTaskListReader, readProjectTaskList } from '../workflow/project-task-list.ts'
import {
  type TaskFlowLinkedTaskReferenceRow as LinkedLocalTaskReference,
  type TaskFlowPendingTaskLinkRow as LocalTaskLinkRow,
  taskFlowReadStore,
} from '../workflow/task-flow-store.ts'
import { linkWorkflowTaskLabel, taskLinkStages } from '../workflow/workflow-task-linking.ts'
import {
  type HubTaskKeyMap,
  type HubTaskReference,
  taskKeyMap,
  taskReadRefusal,
  taskReferenceForProjectKey,
} from '../workflow/workflow-task-reference.ts'
import { linkWorkflowQuestionTaskReference } from './question-mutation.ts'
import { enqueueRunRecord, isRunRecordEligible, runRecordFinishedAt } from './run-outbox.ts'

type TaskLinkSource = 'launch_key' | 'review_ref' | 'branch' | 'turn'
type ProjectLinkSource = 'task-project' | 'cwd' | 'scratchpad-cwd'

export type RunLinkFacts = {
  record_id: string
  job: string
  launch_key: string | null
  review_ref: string | null
  branch: string | null
  cwd: string | null
  launch_cwd: string | null
  probe: number
  parent_run_record_id: string | null
  task_record_id: string | null
  project_record_id: string | null
}

export type DerivedRunLinks = {
  record_id: string
  task_record_id?: string
  project_record_id?: string
  task_source?: TaskLinkSource
  project_source?: ProjectLinkSource
  resolved_project?: Project
}

export type NewRunLinkFacts = {
  key: string | null
  cwd: string | null
  launchCwd: string | null
  probe: boolean
  inheritedTaskRecordId?: string | null
  inheritedProjectRecordId?: string | null
  resolvedTaskRecordId?: string | null
  projectRecordId: string | null
}

export type RunTaskLinkReport = {
  dry_run: boolean
  task_links_by_source: Record<TaskLinkSource, number>
  project_links_by_source: Record<ProjectLinkSource, number>
  without_task_by_job: Record<string, number>
  keys_naming_no_task: Record<string, number>
  keys_naming_task_in_other_project: Record<string, number>
  without_task_or_project_by_job: Record<string, number>
  local_task_links: Record<LocalTaskLinkTable, LocalTaskLinkResult>
}

type LocalTaskLinkTable = 'workflow_cursor' | 'question' | 'port_ref' | 'presence'
type LocalTaskLinkResult = {
  linked: number
  unlinkable: number
  unmatched_keys: Record<string, number>
}
type PendingLocalTaskLink = {
  table: LocalTaskLinkTable
  id: string
  taskId: string
  project: string
  taskKey: string
}

type LocalTaskLinkConfigBase = {
  pendingRows(
    database: Database,
    taskFlowClient?: RecordTaskFlowClient,
  ): Promise<LocalTaskLinkRow[]>
  linkedRows(
    database: Database,
    taskFlowClient?: RecordTaskFlowClient,
  ): Promise<LinkedLocalTaskReference[]>
}
type HostedFirstTaskLinkConfig = LocalTaskLinkConfigBase & {
  regime: 'hosted-first'
  write(
    database: Database,
    update: PendingLocalTaskLink,
    taskFlowClient?: RecordTaskFlowClient,
  ): Promise<unknown>
}
type SynchronousTaskLinkConfig = LocalTaskLinkConfigBase & {
  regime: 'synchronous'
  write(database: Database, update: PendingLocalTaskLink): void
}
type LocalTaskLinkConfig = HostedFirstTaskLinkConfig | SynchronousTaskLinkConfig

const LOCAL_TASK_LINKS = {
  workflow_cursor: {
    regime: 'hosted-first',
    pendingRows: async (database, client) =>
      taskFlowReadStore(database, client).pendingTaskLinks('workflow_cursor'),
    linkedRows: async (database, client) =>
      taskFlowReadStore(database, client).linkedTaskReferences('workflow_cursor'),
    write: (database, update, taskFlowClient) =>
      linkWorkflowTaskLabel(
        database,
        {
          project: update.project,
          workflowKey: update.taskKey,
          taskRecordId: update.taskId,
        },
        taskFlowClient,
      ),
  },
  question: {
    regime: 'hosted-first',
    pendingRows: async (database, client) =>
      taskFlowReadStore(database, client).pendingTaskLinks('question'),
    linkedRows: async (database, client) =>
      taskFlowReadStore(database, client).linkedTaskReferences('question'),
    write: (database, update) =>
      linkWorkflowQuestionTaskReference(update.id, update.taskId, database),
  },
  port_ref: {
    regime: 'synchronous',
    pendingRows: async (database) =>
      database
        .query<
          LocalTaskLinkRow,
          []
        >(`SELECT r.record_id id,r.task_key,p.name project FROM port_ref r
          JOIN project p ON p.record_id=r.target_project_record_id WHERE r.task_record_id IS NULL`)
        .all(),
    linkedRows: async (database) =>
      database
        .query<LinkedLocalTaskReference, []>(`SELECT r.task_record_id,p.name project FROM port_ref r
          JOIN project p ON p.record_id=r.target_project_record_id WHERE r.task_record_id IS NOT NULL`)
        .all(),
    write: (database, update) => {
      database
        .query('UPDATE port_ref SET task_record_id=? WHERE record_id=? AND task_record_id IS NULL')
        .run(update.taskId, update.id)
    },
  },
  presence: {
    regime: 'synchronous',
    pendingRows: async (database) =>
      database
        .query<
          LocalTaskLinkRow,
          []
        >(`SELECT s.session_id id,s.current_task_key task_key,p.name project FROM presence s
          JOIN project p ON p.record_id=s.project_record_id
          WHERE s.current_task_record_id IS NULL AND s.current_task_key IS NOT NULL`)
        .all(),
    linkedRows: async (database) =>
      database
        .query<
          LinkedLocalTaskReference,
          []
        >(`SELECT s.current_task_record_id task_record_id,p.name project FROM presence s
          JOIN project p ON p.record_id=s.project_record_id WHERE s.current_task_record_id IS NOT NULL`)
        .all(),
    write: (database, update) => {
      database
        .query(
          'UPDATE presence SET current_task_record_id=? WHERE session_id=? AND current_task_record_id IS NULL',
        )
        .run(update.taskId, update.id)
    },
  },
} satisfies Record<LocalTaskLinkTable, LocalTaskLinkConfig>

const localTaskLinkTables = () => Object.keys(LOCAL_TASK_LINKS) as LocalTaskLinkTable[]

const TASK_TOKEN = /(?<![A-Za-z0-9])([A-Z][A-Z0-9]+-[0-9]+)(?![0-9])/g

const projectTaskRecordKey = (project: string, recordId: string) => `${project}\0${recordId}`

function taskForKey(
  key: string,
  project: string | null,
  tasks: HubTaskKeyMap,
  registered: readonly Project[],
): HubTaskReference | null {
  const resolvedProject = project ?? projectForTaskKey(key, registered)?.name ?? null
  return resolvedProject ? taskReferenceForProjectKey(tasks, resolvedProject, key) : null
}

function taskFromText(
  text: string | null,
  project: string | null,
  tasks: HubTaskKeyMap,
  registered: readonly Project[],
): HubTaskReference | null {
  if (!text) return null
  for (const match of text.matchAll(TASK_TOKEN)) {
    const task = taskForKey(match[1]!, project, tasks, registered)
    if (task) return task
  }
  return null
}

function pathPrefixLength(path: string, prefix: string, separator: '/' | '-'): number {
  const normalized = prefix.endsWith(separator) ? prefix.slice(0, -1) : prefix
  if (
    path === normalized ||
    (path.startsWith(normalized) && path[normalized.length] === separator)
  ) {
    return normalized.length
  }
  return -1
}

function longestPathProject(path: string | null, registered: readonly Project[]): Project | null {
  if (!path) return null
  let best: Project | null = null
  let bestLength = -1
  for (const project of registered) {
    const length = pathPrefixLength(path, project.path, '/')
    if (length > bestLength) {
      best = project
      bestLength = length
    }
  }
  return best
}

function longestScratchpadProject(
  path: string | null,
  registered: readonly Project[],
): Project | null {
  if (!path) return null
  let best: Project | null = null
  let bestLength = -1
  for (const segment of path.split('/').filter((part) => part.startsWith('-Users-'))) {
    for (const project of registered) {
      const encoded = project.path.replaceAll('/', '-')
      const length = pathPrefixLength(segment, encoded, '-')
      if (length > bestLength) {
        best = project
        bestLength = length
      }
    }
  }
  return best
}

type ResolvedRunProject = {
  project: Project | null
  source?: Extract<ProjectLinkSource, 'cwd' | 'scratchpad-cwd'>
}

function resolveRunProject(
  run: RunLinkFacts,
  registered: readonly Project[],
  registeredById: ReadonlyMap<string, Project>,
): ResolvedRunProject {
  if (run.project_record_id) {
    return { project: registeredById.get(run.project_record_id) ?? null }
  }
  const direct =
    longestPathProject(run.cwd, registered) ?? longestPathProject(run.launch_cwd, registered)
  if (direct) return { project: direct, source: 'cwd' }
  const scratch =
    longestScratchpadProject(run.cwd, registered) ??
    longestScratchpadProject(run.launch_cwd, registered)
  return scratch ? { project: scratch, source: 'scratchpad-cwd' } : { project: null }
}

function deriveTaskLink(
  run: RunLinkFacts,
  project: string | null,
  tasks: HubTaskKeyMap,
  registered: readonly Project[],
  resolvedTasks: ReadonlyMap<string, string | null>,
): Pick<DerivedRunLinks, 'task_record_id' | 'task_source'> {
  if (run.task_record_id !== null || run.probe === 1) return {}
  const sources = [
    [
      'launch_key',
      run.launch_key ? taskForKey(run.launch_key, project, tasks, registered) : undefined,
    ],
    ['review_ref', taskFromText(run.review_ref, project, tasks, registered)],
    ['branch', taskFromText(run.branch, project, tasks, registered)],
  ] as const
  for (const [source, found] of sources) {
    if (found) return { task_record_id: found.record_id, task_source: source }
  }
  const inherited = run.parent_run_record_id ? resolvedTasks.get(run.parent_run_record_id) : null
  return inherited ? { task_record_id: inherited, task_source: 'turn' } : {}
}

function deriveProjectLink(
  run: RunLinkFacts,
  taskRecordId: string | null | undefined,
  tasksById: ReadonlyMap<string, HubTaskReference>,
  registeredByName: ReadonlyMap<string, Project>,
  resolvedRunProject: ResolvedRunProject,
): Pick<DerivedRunLinks, 'project_record_id' | 'project_source'> {
  if (run.project_record_id !== null || run.probe === 1) return {}
  const linkedTask = taskRecordId ? tasksById.get(taskRecordId) : undefined
  const taskProject = linkedTask ? registeredByName.get(linkedTask.project) : undefined
  if (taskProject) {
    return { project_record_id: taskProject.recordId, project_source: 'task-project' }
  }
  return resolvedRunProject.project && resolvedRunProject.source
    ? {
        project_record_id: resolvedRunProject.project.recordId,
        project_source: resolvedRunProject.source,
      }
    : {}
}

/** Roots precede turns so a turn can inherit a root link derived in this pass. */
export function deriveRunLinks(
  runs: readonly RunLinkFacts[],
  tasks: HubTaskKeyMap,
  registered: readonly Project[],
): DerivedRunLinks[] {
  const ordered = [...runs].sort(
    (a, b) => Number(a.parent_run_record_id !== null) - Number(b.parent_run_record_id !== null),
  )
  const resolvedTasks = new Map(runs.map((run) => [run.record_id, run.task_record_id]))
  const registeredByName = new Map(registered.map((project) => [project.name, project]))
  const registeredById = new Map(registered.map((project) => [project.recordId, project]))
  const taskRows = [...tasks.values()].flat()
  const tasksById = new Map(taskRows.map((task) => [task.record_id, task]))
  return ordered.map((run) => {
    const runProject = resolveRunProject(run, registered, registeredById)
    const taskLink = deriveTaskLink(
      run,
      runProject.project?.name ?? null,
      tasks,
      registered,
      resolvedTasks,
    )
    const taskRecordId = taskLink.task_record_id ?? run.task_record_id
    const taskProject = taskRecordId
      ? registeredByName.get(tasksById.get(taskRecordId)?.project ?? '')
      : undefined
    const projectLink = deriveProjectLink(
      run,
      taskRecordId,
      tasksById,
      registeredByName,
      runProject,
    )
    resolvedTasks.set(run.record_id, taskLink.task_record_id ?? run.task_record_id)
    return {
      record_id: run.record_id,
      ...taskLink,
      ...projectLink,
      ...(runProject.project || taskProject
        ? { resolved_project: runProject.project ?? taskProject }
        : {}),
    }
  })
}

/** Applies the recorded-row policy to the facts known before a new run is inserted. */
export function deriveNewRunLinks(
  input: NewRunLinkFacts,
  tasks: HubTaskKeyMap,
  registered: readonly Project[],
): { taskRecordId: string | null; projectRecordId: string | null } {
  const inheritedProjectRecordId = input.inheritedProjectRecordId ?? null
  const facts: RunLinkFacts = {
    record_id: 'new-run',
    job: 'new-run',
    launch_key: input.key,
    review_ref: null,
    branch: null,
    cwd: input.cwd,
    launch_cwd: input.launchCwd,
    probe: input.probe ? 1 : 0,
    parent_run_record_id: null,
    task_record_id: input.inheritedTaskRecordId ?? input.resolvedTaskRecordId ?? null,
    project_record_id: inheritedProjectRecordId ?? input.projectRecordId,
  }
  const derived = deriveRunLinks([facts], tasks, registered)[0]!
  return {
    taskRecordId: derived.task_record_id ?? facts.task_record_id,
    projectRecordId: derived.project_record_id ?? facts.project_record_id,
  }
}

async function hubTaskMap(
  registered: readonly Project[],
  reader: ProjectTaskListReader = readProjectTaskList,
): Promise<{
  byProjectKey: HubTaskKeyMap
  byProjectId: Map<string, HubTaskReference>
}> {
  const allTasks: HubTaskReference[] = []
  const byProjectId = new Map<string, HubTaskReference>()
  for (const project of registered) {
    let projectTasks: HubTaskReference[]
    try {
      projectTasks = await reader(project.name)
    } catch (error) {
      throw taskReadRefusal(project.name, error instanceof Error ? error.message : String(error))
    }
    for (const task of projectTasks) {
      byProjectId.set(projectTaskRecordKey(task.project, task.record_id), task)
    }
    allTasks.push(...projectTasks)
  }
  return {
    byProjectKey: taskKeyMap(allTasks),
    byProjectId,
  }
}

function emptyReport(dryRun: boolean): RunTaskLinkReport {
  return {
    dry_run: dryRun,
    task_links_by_source: { launch_key: 0, review_ref: 0, branch: 0, turn: 0 },
    project_links_by_source: { 'task-project': 0, cwd: 0, 'scratchpad-cwd': 0 },
    without_task_by_job: {},
    keys_naming_no_task: {},
    keys_naming_task_in_other_project: {},
    without_task_or_project_by_job: {},
    local_task_links: Object.fromEntries(
      localTaskLinkTables().map((table) => [
        table,
        { linked: 0, unlinkable: 0, unmatched_keys: {} },
      ]),
    ) as Record<LocalTaskLinkTable, LocalTaskLinkResult>,
  }
}

function increment(group: Record<string, number>, key: string): void {
  group[key] = (group[key] ?? 0) + 1
}

function recordUnlinkedLaunchKey(
  report: RunTaskLinkReport,
  key: string,
  tasks: HubTaskKeyMap,
): void {
  const namesAnyTask = [...tasks.values()].flat().some((task) => task.key === key)
  increment(
    namesAnyTask ? report.keys_naming_task_in_other_project : report.keys_naming_no_task,
    key,
  )
}

function applyRunLinkFactsToReport(
  report: RunTaskLinkReport,
  runs: readonly RunLinkFacts[],
  links: readonly DerivedRunLinks[],
  tasks: HubTaskKeyMap,
): void {
  const byId = new Map(runs.map((run) => [run.record_id, run]))
  for (const link of links) {
    const run = byId.get(link.record_id)!
    if (link.task_source) report.task_links_by_source[link.task_source]++
    if (link.project_source) report.project_links_by_source[link.project_source]++
    const taskId = link.task_record_id ?? run.task_record_id
    const projectId = link.project_record_id ?? run.project_record_id
    if (taskId === null) increment(report.without_task_by_job, run.job)
    if (taskId === null && run.launch_key) recordUnlinkedLaunchKey(report, run.launch_key, tasks)
    if (run.probe !== 1 && taskId === null && projectId === null)
      increment(report.without_task_or_project_by_job, run.job)
  }
}

async function persistRunTaskLinks(
  database: Database,
  links: readonly DerivedRunLinks[],
  pendingUpdates: readonly PendingLocalTaskLink[],
  taskFlowClient?: RecordTaskFlowClient,
): Promise<void> {
  const hostedFirst = pendingUpdates.filter(
    (update) => LOCAL_TASK_LINKS[update.table].regime === 'hosted-first',
  )
  const synchronous = pendingUpdates.filter(
    (update) => LOCAL_TASK_LINKS[update.table].regime === 'synchronous',
  )
  for (const update of hostedFirst) await writeHostedFirstTaskLink(database, update, taskFlowClient)
  writeTransaction(() => {
    const updateRun = database.query(
      `UPDATE run SET task_record_id=COALESCE(task_record_id,?),
                      project_record_id=COALESCE(project_record_id,?)
       WHERE record_id=?`,
    )
    for (const link of links) {
      if (!link.task_record_id && !link.project_record_id) continue
      updateRun.run(link.task_record_id ?? null, link.project_record_id ?? null, link.record_id)
      const linkedRun = database
        .query<
          {
            job: string
            status: string
            finished_at: string
            parent_run_record_id: string | null
          },
          [string]
        >(
          `SELECT job,status,COALESCE(last_event_at,started_at) AS finished_at,
                  parent_run_record_id
           FROM run WHERE record_id=?`,
        )
        .get(link.record_id)!
      if (!isRunRecordEligible(linkedRun.status, linkedRun.job)) continue
      const finishedAt = runRecordFinishedAt(
        database,
        link.record_id,
        linkedRun.parent_run_record_id,
        linkedRun.finished_at,
      )
      enqueueRunRecord(database, link.record_id, machineId(), finishedAt)
    }
    for (const update of synchronous) writeSynchronousTaskLink(database, update)
  }, database)
}

export async function linkRunTasks(
  options: { dryRun: boolean },
  dependencies: {
    database?: Database
    registeredProjects?: readonly Project[]
    hubReader?: ProjectTaskListReader
    taskFlowClient?: RecordTaskFlowClient
  } = {},
): Promise<RunTaskLinkReport> {
  const database = dependencies.database ?? (options.dryRun ? db() : writableDb())
  const registered = dependencies.registeredProjects ?? projects(undefined, database)
  const taskIndex = await hubTaskMap(registered, dependencies.hubReader)
  const tasks = taskIndex.byProjectKey
  const runs = database
    .query<RunLinkFacts, []>(
      `SELECT record_id,job,launch_key,review_ref,branch,cwd,launch_cwd,probe,
              parent_run_record_id,task_record_id,project_record_id
       FROM run ORDER BY number`,
    )
    .all()
  const links = deriveRunLinks(runs, tasks, registered)
  const report = emptyReport(options.dryRun)
  applyRunLinkFactsToReport(report, runs, links, tasks)
  const pendingUpdates = await deriveLocalTaskLinks(
    database,
    taskIndex,
    report,
    dependencies.taskFlowClient,
  )
  if (!options.dryRun)
    await persistRunTaskLinks(database, links, pendingUpdates, dependencies.taskFlowClient)
  return report
}

async function deriveLocalTaskLinks(
  database: Database,
  tasks: Awaited<ReturnType<typeof hubTaskMap>>,
  report: RunTaskLinkReport,
  taskFlowClient?: RecordTaskFlowClient,
): Promise<PendingLocalTaskLink[]> {
  const pending: PendingLocalTaskLink[] = []
  const skippedStages = skippedStageReader(database, taskFlowClient)
  for (const table of localTaskLinkTables()) {
    for (const row of await localTaskLinkRows(database, table, taskFlowClient)) {
      const task = taskReferenceForProjectKey(tasks.byProjectKey, row.project, row.task_key)
      if (!task) {
        increment(report.local_task_links[table].unmatched_keys, row.task_key)
        continue
      }
      const update = {
        table,
        id: row.id,
        taskId: task.record_id,
        project: row.project,
        taskKey: row.task_key,
      }
      const skipped = table === 'workflow_cursor' && (await skippedStages(update)).has(row.id)
      report.local_task_links[table][skipped ? 'unlinkable' : 'linked']++
      pending.push(update)
    }
  }
  return pending
}

/** Asks linking itself which stages it will skip, once for each project and key. */
function skippedStageReader(database: Database, taskFlowClient?: RecordTaskFlowClient) {
  const read = new Map<string, Set<string>>()
  return async (update: PendingLocalTaskLink): Promise<Set<string>> => {
    const scope = projectTaskRecordKey(update.project, update.taskKey)
    const known = read.get(scope)
    if (known) return known
    const { unlinkableIds } = await taskLinkStages(
      database,
      { project: update.project, workflowKey: update.taskKey, taskRecordId: update.taskId },
      taskFlowClient,
    )
    read.set(scope, unlinkableIds)
    return unlinkableIds
  }
}

async function localTaskLinkRows(
  database: Database,
  table: LocalTaskLinkTable,
  taskFlowClient?: RecordTaskFlowClient,
): Promise<LocalTaskLinkRow[]> {
  return LOCAL_TASK_LINKS[table].pendingRows(database, taskFlowClient)
}

async function writeHostedFirstTaskLink(
  database: Database,
  update: PendingLocalTaskLink,
  taskFlowClient?: RecordTaskFlowClient,
): Promise<void> {
  const config = LOCAL_TASK_LINKS[update.table]
  if (config.regime !== 'hosted-first')
    throw new Error(`task link ${update.table} is not hosted-first`)
  await config.write(database, update, taskFlowClient)
}

function writeSynchronousTaskLink(database: Database, update: PendingLocalTaskLink): void {
  const config = LOCAL_TASK_LINKS[update.table]
  if (config.regime !== 'synchronous')
    throw new Error(`task link ${update.table} is not synchronous`)
  config.write(database, update)
}

function invalidRunTaskReferenceCount(database: Database, tasks: HubTaskKeyMap): number {
  const ids = new Set([...tasks.values()].flat().map((task) => task.record_id))
  const rows = database
    .query<{ task_record_id: string }, []>(
      'SELECT task_record_id FROM run WHERE task_record_id IS NOT NULL',
    )
    .all()
  return rows.filter((row) => !ids.has(row.task_record_id)).length
}

export function formatRunTaskLinkReport(report: RunTaskLinkReport): string[] {
  const format = (rows: Record<string, number>) =>
    Object.entries(rows)
      .filter(([, count]) => count > 0)
      .map(([name, count]) => `${name} ${count}`)
      .join(', ') || 'none'
  const local = Object.entries(report.local_task_links).flatMap(([table, result]) => [
    `${table} task links: ${result.linked}, unlinkable ${result.unlinkable}`,
    `${table} keys naming no task: ${format(result.unmatched_keys)}`,
  ])
  return [
    `task links: ${format(report.task_links_by_source)}`,
    `project links: ${format(report.project_links_by_source)}`,
    `without task by job: ${format(report.without_task_by_job)}`,
    `keys naming no task in any project: ${format(report.keys_naming_no_task)}`,
    `keys naming a task only outside the run project: ${format(report.keys_naming_task_in_other_project)}`,
    `without task or project by job: ${format(report.without_task_or_project_by_job)}`,
    ...local,
  ]
}

export async function sweepRunTaskLinks(
  dryRun: boolean,
  hubReader: ProjectTaskListReader,
): Promise<{ kind: 'log' | 'error'; line: string }> {
  try {
    const linked = await linkRunTasks({ dryRun }, { hubReader })
    const taskLinks = Object.values(linked.task_links_by_source).reduce(
      (sum, count) => sum + count,
      0,
    )
    const projectLinks = Object.values(linked.project_links_by_source).reduce(
      (sum, count) => sum + count,
      0,
    )
    const localLinks = Object.values(linked.local_task_links).reduce(
      (sum, result) => sum + result.linked,
      0,
    )
    const localReports = Object.entries(linked.local_task_links).map(([table, result]) => {
      const unmatched = Object.entries(result.unmatched_keys)
        .map(([key, count]) => `${key} ${count}`)
        .join(', ')
      return `${table} linked ${result.linked}, unlinkable ${result.unlinkable}, unmatched ${unmatched || 'none'}`
    })
    return {
      kind: 'log',
      line: `run links: task ${taskLinks}, project ${projectLinks}, related rows ${localLinks}; ${localReports.join('; ')}`,
    }
  } catch (error) {
    return {
      kind: 'error',
      line: `run links unavailable: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

export async function runTaskReferenceDoctorLine(): Promise<string> {
  try {
    const tasks = await hubTaskMap(projects())
    const database = db()
    const related = await Promise.all(
      localTaskLinkTables().map(async (table) => {
        const rows = await LOCAL_TASK_LINKS[table].linkedRows(database, undefined)
        const invalid = rows.filter(
          (row) =>
            tasks.byProjectId.get(projectTaskRecordKey(row.project, row.task_record_id))
              ?.record_id !== row.task_record_id,
        ).length
        return `${table} ${invalid}`
      }),
    )
    return `run task refs  ${invalidRunTaskReferenceCount(db(), tasks.byProjectKey)} run; ${related.join(', ')} name no task in hub`
  } catch (error) {
    return `run task refs  unavailable — ${error instanceof Error ? error.message : String(error)}`
  }
}
