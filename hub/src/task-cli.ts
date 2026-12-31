import { readFileSync, writeFileSync } from 'node:fs'
import { type Command, Option } from 'commander'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { requestedSpace, TASK_DOCUMENT_ALIAS } from '../../shared/command-space.ts'
import {
  REMOVED_OVERRIDE_FLAGS,
  renderOverrideEntry,
  renderRemovedFlagRefusal,
} from '../../shared/override-vocabulary.ts'
import { refusal, renderRefusal } from '../../shared/refusal.ts'
import { TASK_CLOSED_WITH_RESIDUE_EXIT_CODE } from '../../shared/task-close-exit.ts'
import { TASK_DOCUMENT_RULES, TASK_DOCUMENT_TYPES } from '../../shared/task-document-shape.ts'
import { TASK_TITLE_MAX } from '../../shared/task-shape.ts'
import {
  TASK_SHAPE_CONTRACT_FILE,
  taskShapeContractText,
} from '../../shared/task-shape-contract.ts'
import { taskWritingGuide } from '../../shared/task-writing-guide.ts'
import { ARRAY_MCP_STATUS_WRITE_CONFIRM } from '../../shared/trackers.ts'
import { TASK_COMMENT_MAX } from '../../shared/write-shape.ts'
import { PresenceOption } from './cli-command.ts'
import { requireDatabase } from './db.ts'
import { credentials, Mcp, trackerCredentialRefusal } from './mcp.ts'
import { projects } from './projects.ts'
import { hubCommandSpace } from './record-command-space.ts'
import { refusalPass } from './refusal-pass-port.ts'
import {
  createTask,
  DuplicateTaskError,
  deleteTaskComment,
  duplicateCandidates,
  editTaskComment,
  showTask,
} from './task.ts'
import { closeThenPrune } from './task-close.ts'
import { TaskClosedWithResidueError } from './task-closed-residue.ts'
import {
  checkTaskCreationSpace,
  listCommandTaskDocuments,
  listCommandTasks,
  taskCommandScope,
} from './task-command-space.ts'
import {
  createTaskDocument,
  deleteTaskDocument,
  getTaskDocument,
  listTaskDocuments,
  updateTaskDocument,
} from './task-document.ts'
import { exportTaskDocuments } from './task-document-export.ts'
import { assertNewVerbRole, assertSetVerbRole, putTaskDocument } from './task-document-put.ts'
import {
  formatTaskDocumentShapeReport,
  measureTaskDocumentShape,
} from './task-document-shape-report.ts'
import { getTaskDocumentVersion, listTaskDocumentVersions } from './task-document-versions.ts'
import { duplicateTaskRefusal } from './task-duplicate-refusal.ts'
import { runHostedTaskMaintenance } from './task-hosted-cli.ts'
import { importTasks } from './task-import.ts'
import { machineAttribution } from './task-machine-attribution.ts'
import {
  printPreviousTaskDocument,
  printShownTask,
  printShownTaskDocument,
  printTaskDocumentVersions,
  printTaskRow,
} from './task-print.ts'
import { TASK_SHAPE_READ_CALLS, TASK_SHAPE_READ_SECONDS } from './task-shape-read.ts'
import { formatTaskShapeReport } from './task-shape-report.ts'
import { countTaskShape } from './task-shape-run.ts'
import { readTaskState } from './task-state.ts'
import { createAdvertisedTrackerTaskKey } from './tracker-new.ts'
import { createTrackerOwnedTask, refreshTrackerTask } from './tracker-task-cli.ts'
import {
  closeTaskThroughTracker,
  commentTaskThroughTracker,
  setTaskThroughTracker,
} from './tracker-task-write.ts'

type TaskOptions = {
  abandon?: string
  allComments?: boolean
  allowDuplicate?: string | boolean
  assignee?: string
  body?: string
  bodyFile?: string
  confirm?: string
  cursor?: string
  dryRun?: boolean
  force?: boolean
  fresh?: boolean
  json?: boolean
  keepBranches?: boolean
  noParent?: boolean
  noRole?: boolean
  onlyPresentElsewhere?: boolean
  parent?: string
  project?: string
  repair?: boolean
  role?: string
  status?: string
  title?: string
  version?: string
  expect?: string
}

const open = () => requireDatabase()
const required = (options: TaskOptions, name: keyof TaskOptions): string => {
  const value = options[name]
  if (typeof value !== 'string' || !value.trim())
    throw new Error(`--${camelToDash(name)} is required`)
  return value
}
const optional = (options: TaskOptions, name: keyof TaskOptions): string | undefined => {
  const value = options[name]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !value.trim())
    throw new Error(`--${camelToDash(name)} is required`)
  return value
}
const camelToDash = (value: string) =>
  value.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)

function expectedRevision(options: TaskOptions, key: string): number | undefined {
  if (options.expect === undefined) return undefined
  const value = Number(required(options, 'expect'))
  if (!Number.isInteger(value) || value <= 0)
    throw new Error(
      `--expect expects a revision number from \`${PLATFORM_SLUG} task show ${key.toUpperCase()}\``,
    )
  return value
}

function taskBody(options: TaskOptions): string | undefined {
  if (options.body !== undefined && options.bodyFile !== undefined)
    throw new Error('--body and --body-file are mutually exclusive')
  if (options.bodyFile !== undefined) return readFileSync(required(options, 'bodyFile'), 'utf8')
  return options.body === undefined ? undefined : required(options, 'body')
}

/** The row the shared vocabulary keeps for the removed `--allow-duplicate`. */
const REMOVED_ALLOW_DUPLICATE = REMOVED_OVERRIDE_FLAGS.find((row) =>
  row.verbs.includes('task new'),
)!
const removedAllowDuplicateOption = (): Option =>
  new Option(REMOVED_ALLOW_DUPLICATE.flag).hideHelp()

/** Refuses the removed `--allow-duplicate`, naming the entry form that replaces it. Passes nothing. */
function refuseRemovedAllowDuplicate(options: TaskOptions): void {
  if (options.allowDuplicate === undefined) return
  const row = REMOVED_ALLOW_DUPLICATE
  const rendered = renderRemovedFlagRefusal({
    bin: PLATFORM_SLUG,
    verb: 'task new',
    used: [row],
    remedy: refusalPass().remedy(row.passes).text,
  })
  throw new Error(
    renderRefusal(
      refusal('task.allow-duplicate-removed', rendered.condition, {
        kind: 'edit',
        text: rendered.remedy,
      }),
    ),
  )
}

async function createTaskCommand(options: TaskOptions): Promise<void> {
  const project = required(options, 'project')
  const namedSpaceId = await checkTaskCreationSpace(project)
  const title = required(options, 'title')
  const body = taskBody(options)
  const delay = Number(process.env.BOTTEGA_TEST_DUPLICATE_DELAY_MS ?? 0)
  const afterDuplicateSearch =
    delay > 0
      ? () => {
          const marker = process.env.BOTTEGA_TEST_DUPLICATE_MARKER
          if (marker) writeFileSync(marker, '')
          Bun.sleepSync(delay)
        }
      : undefined
  try {
    const input = {
      project,
      title,
      body,
      status: options.status,
      parent: options.parent,
    }
    const trackerKey = await createTrackerOwnedTask(input, {
      afterDuplicateSearch,
    })
    if (trackerKey) console.log(trackerKey)
    else
      console.log(
        (
          await createTask(input, {
            afterDuplicateSearch,
            namedSpaceId,
          })
        ).key,
      )
  } catch (error) {
    if (!(error instanceof DuplicateTaskError)) throw error
    throw new Error(renderRefusal(duplicateTaskRefusal(error.candidates)))
  }
}

async function showTaskCommand(key: string, options: TaskOptions): Promise<void> {
  const scope = await taskCommandScope(key, options.project)
  const freshness = options.fresh ? await refreshTrackerTask(key, scope.project) : null
  const shown = freshness?.shown ?? (await showTask(key, scope))
  if (options.json) {
    console.log(
      JSON.stringify(
        freshness?.trackerRead
          ? {
              ...shown,
              tracker_updated_at: freshness.trackerUpdatedAt,
              tracker_comments_verifiable: freshness.commentsVerifiable,
              tracker_comment_ids: freshness.commentIds,
            }
          : shown,
      ),
    )
    return
  }
  const state = await readTaskState(shown.task.key).then(
    (read) => read.items,
    () => null,
  )
  printShownTask(shown, { state, allComments: Boolean(options.allComments) })
}

async function closeTask(key: string, options: TaskOptions): Promise<void> {
  let result: Awaited<ReturnType<typeof closeThenPrune>>
  try {
    result = await closeThenPrune(
      key,
      await taskCommandScope(key, options.project),
      Boolean(options.keepBranches),
      optional(options, 'abandon'),
      await machineAttribution(),
      ARRAY_MCP_STATUS_WRITE_CONFIRM,
      {
        close: (key, scope, attribution, closeOptions) =>
          closeTaskThroughTracker(key, scope, attribution, closeOptions),
        cursorAbandoned: (cursor) =>
          console.log(`cursor ${cursor.number} ${cursor.workflow}: abandoned (${cursor.reason})`),
      },
    )
  } catch (error) {
    handleTaskClosedWithResidue(error)
    return
  }
  const { closed, pruned } = result
  printTaskRow(closed)
  if (!pruned) return
  console.log(`branches: deleted ${pruned.deleted.length}; kept ${pruned.kept.length}`)
  for (const branch of pruned.operator)
    console.log(
      `${branch.state}: ${branch.branch} (${branch.commitsNotOnTrunk} commits not on trunk); ${branch.command}`,
    )
}

export function handleTaskClosedWithResidue(error: unknown): void {
  if (!(error instanceof TaskClosedWithResidueError)) throw error
  printTaskRow(error.task)
  console.error(error.message)
  process.exitCode = TASK_CLOSED_WITH_RESIDUE_EXIT_CODE
}

function taskOptions(command: Command): TaskOptions {
  return command.opts() as TaskOptions
}

const commonBody = (command: Command) =>
  command
    .option('--body <text>', 'use this text as the task body')
    .option('--body-file <path>', 'read the task body from this file')

function registerTaskCreationCommands(task: Command): void {
  commonBody(
    task
      .command('new')
      .description(
        `create a task in its configured destination; a possible duplicate passes only through ${renderOverrideEntry({ bin: PLATFORM_SLUG, code: 'task.possible-duplicate', followedBy: 'task new ...' })}; a title over ${TASK_TITLE_MAX} characters or a description without '## Objective' and '## Acceptance criteria' sections is refused, so pass --body-file`,
      )
      .option('--project <X>', 'name the task project')
      .option('--title <text>', 'set the task title')
      .option('--status <Y>', 'set the initial task status')
      .option('--parent <key>', 'set the parent task key')
      .addOption(removedAllowDuplicateOption())
      .addHelpText('after', `\n${taskWritingGuide()}`),
  ).action(async (_options, command) => {
    refuseRemovedAllowDuplicate(taskOptions(command))
    open()
    await createTaskCommand(taskOptions(command))
  })
  task
    .command('duplicates')
    .description('find possible duplicate tasks for a title')
    .option('--project <X>', 'search tasks in this project')
    .option('--title <text>', 'find tasks similar to this title')
    .option('--json', 'write the candidates as JSON')
    .action(async (_options, command) => {
      open()
      const options = taskOptions(command)
      const rows = duplicateCandidates(
        await listCommandTasks({ project: required(options, 'project') }),
        required(options, 'title'),
      )
      if (!options.json) throw new Error(`${PLATFORM_SLUG} task duplicates requires --json`)
      console.log(JSON.stringify(rows))
    })
  task
    .command('tracker-new')
    .description('create a task directly in the configured tracker')
    .option('--project <X>', 'name the tracker project')
    .option('--title <text>', 'set the task title')
    .option('--body <text>', 'set the task body')
    .action(async (_options, command) => {
      open()
      const options = taskOptions(command)
      const project = projects().find(
        (candidate) => candidate.name === required(options, 'project'),
      )
      if (!project) throw new Error(`unknown project '${options.project}'`)
      const tracker = project.settings.tracker
      if (!tracker) throw new Error(`project ${project.name} has no usable tracker configured`)
      const auth = await credentials(project.name)
      if (!auth) throw new Error(await trackerCredentialRefusal(project.name))
      const status = tracker.openStatuses?.[0]
      if (!status) throw new Error(`project ${project.name} has no open tracker status configured`)
      const client = new Mcp(auth.url, auth.token)
      try {
        await client.initialize()
        console.log(
          await createAdvertisedTrackerTaskKey(client, project, {
            title: required(options, 'title'),
            body: required(options, 'body'),
            status,
          }),
        )
      } finally {
        await client.close()
      }
    })
}

function registerTaskShapeExportCommand(shape: Command): void {
  shape
    .command('export')
    .description('write the task shape as one JSON file that another project keeps a copy of')
    .option('--out <path>', 'write the file here instead of printing it')
    .addHelpText(
      'after',
      [
        '',
        `Use it to create or refresh a project's ${TASK_SHAPE_CONTRACT_FILE}: the limits, sections, document types,`,
        'writing guide and pass/fail examples its task tools enforce. It reads no store. Refusals:',
        '  A path that cannot be written: name a file in an existing, writable directory.',
        `Example: ${PLATFORM_SLUG} task shape export --out ../app/${TASK_SHAPE_CONTRACT_FILE}`,
      ].join('\n'),
    )
    .action((options: { out?: string }) => {
      const text = taskShapeContractText()
      if (options.out === undefined) {
        process.stdout.write(text)
        return
      }
      try {
        writeFileSync(options.out, text)
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException
        throw new Error(
          `${options.out} could not be written (${code}); run \`${PLATFORM_SLUG} task shape export --out <path>\` with a file in an existing, writable directory`,
          { cause: error },
        )
      }
    })
}

function registerTaskShapeCommand(task: Command): void {
  const shape = task.command('shape')
  registerTaskShapeExportCommand(shape)
  shape
    .description(
      'count the tasks whose title or description breaks the task shape, and the unfinished tasks holding requirements in both the description and a document; closed tracker descriptions are read only with --list, and are otherwise reported as unread; counts only tasks changed or closed in the last 30 days, reaching back to the last complete read when that is older, unless --since says otherwise; skips tasks deleted in their tracker',
    )
    .option('--project <X>', 'limit the count to this project')
    .option(
      '--since <date>',
      "count tasks changed or closed from this day (YYYY-MM-DD, UTC), or 'all'; default 30 days ago or the last complete read if older",
    )
    .option(
      '--until <date>',
      'count tasks changed or closed up to the end of this day (YYYY-MM-DD, UTC)',
    )
    .option(
      '--list',
      'also list the breaking task keys; reads closed tracker descriptions (many tracker calls) unless --closed 0',
    )
    .option('--closed <n>', 'list this many closed tasks, longest descriptions first', '100')
    .option('--read-calls <n>', 'bound the tracker calls', String(TASK_SHAPE_READ_CALLS))
    .option('--read-seconds <n>', 'bound the tracker read time', String(TASK_SHAPE_READ_SECONDS))
    .option('--json', 'write the counts as JSON')
    .action(async (_options, command) => {
      open()
      const options = taskOptions(command)
      const bound = (flag: string, text: unknown): number => {
        const value = Number(text)
        if (Number.isInteger(value) && value >= 0) return value
        throw new Error(`${flag} must be a whole number, not '${text}'`)
      }
      const { range, projects, rangeLine, report, unreadReasons, unsaved } = await countTaskShape({
        project: options.project,
        since: command.opts().since,
        until: command.opts().until,
        list: command.opts().list,
        closed: bound('--closed', command.opts().closed),
        calls: bound('--read-calls', command.opts().readCalls),
        seconds: bound('--read-seconds', command.opts().readSeconds),
      })
      if (!options.json) {
        console.log(rangeLine)
        if (unsaved) console.error(unsaved)
        console.log(formatTaskShapeReport(report, { list: command.opts().list, unreadReasons }))
        return
      }
      const { unfinishedBreaking, closedLongest, unfinishedBoth, ...counts } = report
      console.log(
        JSON.stringify({
          range,
          projects,
          ...(unsaved ? { unsaved } : {}),
          ...counts,
          unreadReasons,
          both: unfinishedBoth.length,
          ...(command.opts().list ? { unfinishedBreaking, closedLongest, unfinishedBoth } : {}),
        }),
      )
    })
}

function registerTaskQueryCommands(task: Command): void {
  task
    .command('list')
    .description('list tasks from the local record')
    .option('--project <X>', 'limit tasks to this project')
    .option('--status <Y>', 'limit tasks to this status')
    .option('--parent <key>', 'limit tasks to this parent task')
    .option('--json', 'write the task rows as JSON')
    .action(async (_options, command) => {
      open()
      const options = taskOptions(command)
      const rows = await listCommandTasks({
        project: options.project,
        status: options.status,
        parent: options.parent,
      })
      if (options.json) console.log(JSON.stringify(rows))
      else if (!rows.length) console.log('no tasks')
      else rows.forEach(printTaskRow)
    })
  registerTaskShapeCommand(task)
  task
    .command('show <key>')
    .description('show a task with its documents and comments')
    .option('--project <X>', 'resolve the task in this project')
    .option('--json', 'write the task record as JSON')
    .option('--fresh', 'refresh the task from its tracker before showing it')
    .option('--all-comments', 'print every comment instead of the newest few')
    .action(async (key, _options, command) => {
      open()
      await showTaskCommand(key, taskOptions(command))
    })
  commonBody(
    task
      .command('set <key>')
      .description(
        `change task fields; external trackers support status when adapted; a replaced title over ${TASK_TITLE_MAX} characters or a description without '## Objective' and '## Acceptance criteria' sections is refused, as is a '## Requirements' section beside a Requirements document`,
      )
      .option('--project <X>', 'resolve the task in this project')
      .option('--title <text>', 'replace the task title')
      .option('--status <Y>', 'replace the task status')
      .option('--parent <key>', 'replace the parent task key')
      .addOption(new PresenceOption('--no-parent', 'clear the parent task'))
      .option('--assignee <name>', 'replace the task assignee')
      .option('--expect <revision>', 'require this task revision for title or body replacement')
      .option('--force', 'allow replacing an existing task body')
      .option('--abandon <reason>', 'record why unlanded work may be abandoned'),
  ).action(async (key, _options, command) => {
    open()
    const options = taskOptions(command)
    if (options.parent !== undefined && options.noParent)
      throw new Error('--parent and --no-parent are mutually exclusive')
    const body = taskBody(options)
    const changes = {
      ...(options.title !== undefined ? { title: required(options, 'title') } : {}),
      ...(options.status !== undefined ? { status: required(options, 'status') } : {}),
      ...(options.parent !== undefined
        ? { parent: required(options, 'parent') }
        : options.noParent
          ? { parent: null }
          : {}),
      ...(body !== undefined ? { body } : {}),
      ...(options.assignee !== undefined ? { assignee: required(options, 'assignee') } : {}),
    }
    if (!Object.keys(changes).length)
      throw new Error(`${PLATFORM_SLUG} task set requires a field to change`)
    const { project, namedSpaceId } = await taskCommandScope(key, options.project)
    const attribution = await machineAttribution()
    try {
      const row = await setTaskThroughTracker(key, { project }, changes, attribution, {
        force: Boolean(options.force),
        namedSpaceId,
        expectedRevision: expectedRevision(options, key),
        abandonReason: optional(options, 'abandon'),
        confirm: ARRAY_MCP_STATUS_WRITE_CONFIRM,
        cursorAbandoned: (cursor) =>
          console.log(`cursor ${cursor.number} ${cursor.workflow}: abandoned (${cursor.reason})`),
      })
      printTaskRow(row)
    } catch (error) {
      handleTaskClosedWithResidue(error)
    }
  })
}

const COMMENT_HELP = `add a comment to a task: one event with pointers, at most ${TASK_COMMENT_MAX} characters; tables and reports are task documents. Over-limit, secret-shaped or misspelled text is refused, and the refusal names the fix`
const COMMENT_EDIT_HELP = `edit one of your task comments; the new text is at most ${TASK_COMMENT_MAX} characters and passes the same secret and spelling checks`

function registerTaskLifecycleCommands(task: Command): void {
  task
    .command('close <key>')
    .description(
      'close a task, release its claims, prune its branches, and clear its stored context',
    )
    .option('--project <X>', 'resolve the task in this project')
    .option('--keep-branches', 'leave the task branches unpruned')
    .option('--abandon <reason>', 'record why unlanded work may be abandoned')
    .action(async (key, _options, command) => {
      open()
      await closeTask(key, taskOptions(command))
    })
  task
    .command('comment <key> <text>')
    .description(COMMENT_HELP)
    .option('--project <X>', 'resolve the task in this project')
    .action(async (key, text, _options, command) => {
      open()
      const comment = await commentTaskThroughTracker(
        key,
        await taskCommandScope(key, taskOptions(command).project),
        text,
        await machineAttribution(),
      )
      console.log(`${comment.task_key} commented ${comment.created_at}`)
    })
  task
    .command('comment-edit <key> <comment-id> <text>')
    .description(COMMENT_EDIT_HELP)
    .option('--project <X>', 'resolve the task in this project')
    .option('--expect <revision>', 'require this current comment revision')
    .action(async (key, commentId, text, _options, command) => {
      open()
      const options = taskOptions(command)
      const edited = await editTaskComment(
        key,
        await taskCommandScope(key, options.project),
        commentId,
        text,
        await machineAttribution(),
        { expectedRevision: expectedRevision(options, key) },
      )
      console.log(`${edited.task_key} comment ${edited.id} edited ${edited.updated_at}`)
    })
  task
    .command('comment-delete <key> <comment-id>')
    .description('delete one of your task comments')
    .option('--project <X>', 'resolve the task in this project')
    .option('--expect <revision>', 'require this current comment revision')
    .action(async (key, commentId, _options, command) => {
      open()
      const options = taskOptions(command)
      await deleteTaskComment(
        key,
        await taskCommandScope(key, options.project),
        commentId,
        await machineAttribution(),
        { expectedRevision: expectedRevision(options, key) },
      )
      console.log(`${key.toUpperCase()} comment ${commentId} deleted`)
    })
}

function registerTaskMaintenanceCommands(task: Command): void {
  task
    .command('import <file>')
    .description('backfill from a clustered commit history')
    .action(async (file) => {
      open()
      console.log(
        `imported ${await importTasks(
          file,
          requestedSpace() === undefined
            ? undefined
            : {
                checkout: process.cwd(),
                beforeImport: async (project) => {
                  await checkTaskCreationSpace(project)
                },
              },
        )} tasks`,
      )
    })
  task
    .command('push')
    .description(
      'audit hosted identity sets across every space; --repair writes missing machine rows to the record',
    )
    .option(
      '--repair',
      'write machine rows missing from the hosted record (hosted task tables directly, synced tables through the outbox)',
    )
    .option('--json', 'write the audit report as JSON')
    .action(async (_options, command) => {
      open()
      await runHostedTaskMaintenance('push', taskOptions(command))
    })
  task
    .command('prune-foreign')
    .description('soft-delete foreign tasks from one hosted space')
    .option('--dry-run', 'list candidates without deleting them')
    .option('--confirm <N>', 'confirm the exact candidate count')
    .option('--project <name>', 'limit candidates to this project')
    .option('--only-present-elsewhere', 'limit candidates to tasks found in their target space')
    .option('--json', 'write the result as JSON')
    .action(async (_options, command) => {
      await runHostedTaskMaintenance('prune-foreign', {
        ...taskOptions(command),
        space: (await hubCommandSpace())?.spaceId,
      })
    })
}

function registerTaskDocumentReadCommands(document: Command): void {
  commonBody(
    document
      .command('new <key>')
      .description('create a filed issue report document on a task')
      .option('--project <X>', 'resolve the task in this project')
      .option('--title <text>', 'set the document title')
      .option(
        '--role <role>',
        `none is accepted: ${TASK_DOCUMENT_TYPES.join(', ')} are written with put, a handoff with agent context set`,
      )
      .addHelpText('after', `\n${TASK_DOCUMENT_RULES}`),
  ).action(async (key, _options, command) => {
    open()
    const options = taskOptions(command)
    assertNewVerbRole(key, options.role)
    const created = await createTaskDocument(
      {
        task: key,
        title: required(options, 'title'),
        body: taskBody(options),
        role: options.role,
      },
      await taskCommandScope(key, options.project),
    )
    console.log(created.label)
  })
  document
    .command('list <key>')
    .description('list documents attached to a task')
    .option('--project <X>', 'resolve the task in this project')
    .option('--json', 'write the document summaries as JSON')
    .action(async (key, _options, command) => {
      open()
      const options = taskOptions(command)
      const documents = await listTaskDocuments(key, await taskCommandScope(key, options.project))
      if (options.json) console.log(JSON.stringify(documents))
      else if (!documents.length) console.log('no documents')
      else
        for (const item of documents)
          console.log(`${item.label}${item.role ? ` [${item.role}]` : ''}  ${item.title}`)
    })
  document
    .command('show <reference>')
    .description('show a task document')
    .option('--project <X>', 'resolve the document in this project')
    .option('--version <token>', 'show this previous version')
    .option('--json', 'write the document as JSON')
    .addHelpText(
      'after',
      `\nAn unknown --version is refused; list them with '${PLATFORM_SLUG} task doc versions <reference>'.`,
    )
    .action(async (reference, _options, command) => {
      open()
      const options = taskOptions(command)
      if (options.version !== undefined) {
        const { document: current, previous } = await getTaskDocumentVersion(
          reference,
          required(options, 'version'),
          { scope: await taskCommandScope(reference, options.project, true) },
        )
        if (options.json) console.log(JSON.stringify(previous))
        else printPreviousTaskDocument(current, previous)
        return
      }
      const item = await getTaskDocument(
        reference,
        await taskCommandScope(reference, options.project, true),
      )
      if (options.json) console.log(JSON.stringify(item))
      else printShownTaskDocument(item)
    })
}

function registerTaskDocumentInventoryCommands(document: Command): void {
  document
    .command('shape')
    .description('count and list the task documents outside the document types, by class')
    .option('--project <X>', 'limit the count to this project')
    .option('--json', 'write the counts and documents as JSON')
    .addHelpText(
      'after',
      [
        '',
        `Use it to see which documents have none of the types ${TASK_DOCUMENT_TYPES.join(', ')}, and why.`,
        'It changes nothing. Refusals:',
        '  An unreachable record: retry when it is reachable; no count is given.',
        '  A project with no declared record space: run the command the refusal names.',
        `Example: ${PLATFORM_SLUG} task doc shape --project app`,
      ].join('\n'),
    )
    .action(async (_options, command) => {
      open()
      const options = taskOptions(command)
      const report = measureTaskDocumentShape(await listCommandTaskDocuments(options.project))
      console.log(options.json ? JSON.stringify(report) : formatTaskDocumentShapeReport(report))
    })
  document
    .command('export <directory>')
    .description('back up every live task document to files, each with a SHA-256 of its body')
    .addHelpText(
      'after',
      [
        '',
        'Use it before changing documents. Each document is one JSON file of its metadata, body and',
        'body_sha256. Previous versions are not exported. It changes no document. Refusals:',
        '  A directory that is not empty: name an empty or new directory.',
        '  An unreachable record: retry when it is reachable; nothing is written.',
        `Example: ${PLATFORM_SLUG} task doc export ./task-documents`,
      ].join('\n'),
    )
    .action(async (directory: string) => {
      open()
      const count = await exportTaskDocuments(directory, () => listCommandTaskDocuments())
      console.log(`${count} documents written to ${directory}`)
    })
}

function registerTaskDocumentVersionCommands(document: Command): void {
  document
    .command('versions <reference>')
    .description('list the previous versions of a Requirements or Plan document, newest first')
    .option('--project <X>', 'resolve the document in this project')
    .option('--cursor <cursor>', 'continue with older versions')
    .option('--json', 'write the versions as JSON')
    .addHelpText(
      'after',
      [
        '',
        'Each line is the version token, when it was replaced, who replaced it and its title.',
        `Read one with '${PLATFORM_SLUG} task doc show <reference> --version <token>'.`,
        '',
        `Example: ${PLATFORM_SLUG} task doc versions DEV-1/2`,
      ].join('\n'),
    )
    .action(async (reference, _options, command) => {
      open()
      const options = taskOptions(command)
      const { document: current, ...page } = await listTaskDocumentVersions(
        reference,
        options.cursor === undefined ? {} : { cursor: required(options, 'cursor') },
        { scope: await taskCommandScope(reference, options.project, true) },
      )
      if (options.json) console.log(JSON.stringify(page))
      else printTaskDocumentVersions(current.label, page)
    })
}

function registerTaskDocumentSetCommand(document: Command): void {
  commonBody(
    document
      .command('set <reference>')
      .description('change fields on a task document')
      .option('--project <X>', 'resolve the document in this project')
      .option('--title <text>', 'replace the document title')
      .option('--role <role>', `replace the document role: ${TASK_DOCUMENT_TYPES.join(', ')}`)
      .addOption(new PresenceOption('--no-role', 'clear the document role'))
      .option('--version <token>', 'the current document version, required')
      .addHelpText(
        'after',
        [
          '',
          'Every change needs --version. Refusals and remedies:',
          `  A missing or stale --version: read it with '${PLATFORM_SLUG} task doc show <reference>' and rerun.`,
          '',
          TASK_DOCUMENT_RULES,
          '',
          `Example: ${PLATFORM_SLUG} task doc set DEV-1/2 --title Plan --version <token>`,
        ].join('\n'),
      ),
  ).action(async (reference, _options, command) => {
    open()
    const options = taskOptions(command)
    if (options.role !== undefined && options.noRole)
      throw new Error('--role and --no-role are mutually exclusive')
    assertSetVerbRole(reference, options.role)
    const body = taskBody(options)
    const changes = {
      ...(options.title !== undefined ? { title: required(options, 'title') } : {}),
      ...(options.role !== undefined
        ? { role: required(options, 'role') }
        : options.noRole
          ? { role: null }
          : {}),
      ...(body !== undefined ? { body } : {}),
      ...(options.version !== undefined ? { expectedVersion: required(options, 'version') } : {}),
    }
    if (!Object.keys(changes).length)
      throw new Error(`${PLATFORM_SLUG} task doc set requires a field to change`)
    const updated = await updateTaskDocument(reference, changes, {
      scope: await taskCommandScope(reference, options.project, true),
    })
    console.log(`${updated.label} updated; version ${updated.version}`)
  })
}

function registerTaskDocumentWriteCommands(document: Command): void {
  commonBody(
    document
      .command('put <key>')
      .description("write a task's document of one type: create it, or revise the one it has")
      .option('--project <X>', 'resolve the task in this project')
      .option('--role <role>', `the document's type, required: ${TASK_DOCUMENT_TYPES.join(', ')}`)
      .option('--version <token>', 'the current version, required to revise')
      .addHelpText(
        'after',
        [
          '',
          'The title is the type name. Refusals and remedies:',
          '  A missing or stale --version on an existing document: rerun with the version the refusal prints.',
          '  A --version when the task has no document of the type: rerun without it.',
          `  The role handoff: a handoff is no document; write it with '${PLATFORM_SLUG} agent context set'.`,
          '',
          TASK_DOCUMENT_RULES,
          '',
          `Example: ${PLATFORM_SLUG} task doc put DEV-1 --role plan --body-file plan.md`,
        ].join('\n'),
      ),
  ).action(async (key, _options, command) => {
    open()
    const options = taskOptions(command)
    const body = taskBody(options)
    if (body === undefined) throw new Error(`${PLATFORM_SLUG} task doc put requires --body-file`)
    const { document: written, created } = await putTaskDocument(
      {
        task: key,
        role: required(options, 'role'),
        body,
        ...(options.version !== undefined ? { expectedVersion: required(options, 'version') } : {}),
      },
      await taskCommandScope(key, options.project),
    )
    console.log(`${written.label} ${created ? 'created' : 'updated'}; version ${written.version}`)
  })
  registerTaskDocumentSetCommand(document)
  document
    .command('rm <reference>')
    .description('remove a task document')
    .option('--project <X>', 'resolve the document in this project')
    .action(async (reference, _options, command) => {
      open()
      const options = taskOptions(command)
      const removed = await deleteTaskDocument(reference, {
        scope: await taskCommandScope(reference, options.project, true),
      })
      console.log(`${removed.label} removed from ${removed.task_key}`)
    })
}

export function registerTaskCommands(program: Command): void {
  const task = program.command('task').description('manage tasks and their documents')
  registerTaskCreationCommands(task)
  registerTaskQueryCommands(task)
  registerTaskLifecycleCommands(task)
  registerTaskMaintenanceCommands(task)
  const document = task
    .command('doc')
    .description('manage documents attached to tasks')
    .alias(TASK_DOCUMENT_ALIAS)
  registerTaskDocumentReadCommands(document)
  registerTaskDocumentVersionCommands(document)
  registerTaskDocumentInventoryCommands(document)
  registerTaskDocumentWriteCommands(document)
}
