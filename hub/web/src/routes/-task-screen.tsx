import { useDocumentVersions } from '@bottega/hub-data/use-document-versions'
import { useTaskRelations } from '@bottega/hub-data/use-task-relations'
import { useTaskState } from '@bottega/hub-data/use-task-state'
import { Badge } from '@bottega/hub-ui/badge'
import { IconButton } from '@bottega/hub-ui/button'
import { Dialog } from '@bottega/hub-ui/dialog'
import { EmptyState } from '@bottega/hub-ui/empty-state'
import { Select } from '@bottega/hub-ui/listbox/select'
import { toast } from '@bottega/hub-ui/toast'
import { relativeTime } from '@bottega/hub-util/format'
import { DocumentSurface } from '@bottega/hub-views/document-surface'
import { TaskMeasures } from '@bottega/hub-views/measures/task-measures'
import { ProjectMark } from '@bottega/hub-views/project-colors'
import { SourceMark } from '@bottega/hub-views/source-mark'
import { taskStatusLook } from '@bottega/hub-views/status-look/task-status'
import { TaskHistory } from '@bottega/hub-views/task-history'
import { TaskPage, type TaskPageSave } from '@bottega/hub-views/task-page'
import type {
  TaskPageDoc,
  TaskPageFact,
  TaskPageVersions,
} from '@bottega/hub-views/task-page/task-rail'
import {
  hasRelations,
  TaskRelationsOutline,
  TaskRelationsTable,
} from '@bottega/hub-views/task-page/task-relations'
import { TaskState, taskStateSections } from '@bottega/hub-views/task-state'
import { CalendarDays, UserRound, X } from 'lucide-react'
import type { ReactNode } from 'react'
import { taskHistoryEntries } from '@/routes/-task-history'
import type { TaskScreenDetail, TaskScreenResult } from '@/routes/-task-screen-data'
import { keepsPreviousVersions } from '../../../../shared/task-document-shape.ts'

function StatusBadge({ task }: { task: TaskScreenDetail['task'] }) {
  if (!task.statusCategory) return <>{task.status ?? 'unknown'}</>
  return (
    <Badge {...taskStatusLook(task.statusCategory)} title={`Hub status: ${task.statusCategory}`}>
      {task.source === 'local' ? task.statusCategory : (task.status ?? task.statusCategory)}
    </Badge>
  )
}

/** The key line names the status as an article's does: its icon and its word, without a badge. */
function statusKeyItem(task: TaskScreenDetail['task']) {
  const label = task.source === 'local' ? task.statusCategory : (task.status ?? task.statusCategory)
  if (!task.statusCategory) return { key: 'status', content: task.status ?? 'unknown' }
  const Icon = taskStatusLook(task.statusCategory).icon
  return { key: 'status', icon: <Icon size={14} aria-hidden />, content: label }
}

export function taskStatusControlValue(detail: TaskScreenDetail): string {
  if (detail.capabilities.statusVocabulary) {
    return detail.task.status ?? detail.task.statusCategory ?? 'open'
  }
  return detail.task.statusCategory ?? 'open'
}

export function statusChangeNotice(
  outcome: { residueMessage: string | null } | { error: unknown },
): { kind: 'warning' | 'error'; message: string } | null {
  if ('error' in outcome) {
    const message = outcome.error instanceof Error ? outcome.error.message : String(outcome.error)
    return { kind: 'error', message: `Status not changed: ${message}` }
  }
  return outcome.residueMessage === null
    ? null
    : { kind: 'warning', message: outcome.residueMessage }
}

function StatusControl({ detail, result }: { detail: TaskScreenDetail; result: TaskScreenResult }) {
  const { setStatus } = result.actions
  if (!detail.capabilities.setStatus.allowed) return <StatusBadge task={detail.task} />
  return (
    <Select
      label="Task status"
      size="sm"
      className="w-full min-w-0"
      value={taskStatusControlValue(detail)}
      options={(detail.capabilities.statusVocabulary ?? []).map((status) => ({
        value: status,
        label: status,
      }))}
      onChange={async (status) => {
        let notice: ReturnType<typeof statusChangeNotice>
        try {
          notice = statusChangeNotice({ residueMessage: await setStatus.run(status) })
        } catch (error) {
          notice = statusChangeNotice({ error })
        }
        if (notice) toast[notice.kind](notice.message)
      }}
    />
  )
}

function sourceLine(task: TaskScreenDetail['task']): string {
  if (task.source === 'local') return 'hub'
  return `${task.project ?? 'external'} · ${task.sourceProtocol ?? 'tracker protocol unknown'}`
}

/** One row per refusal reason, because a hosted or remote task usually refuses every edit alike. */
function refusalFacts(capabilities: TaskScreenDetail['capabilities']): TaskPageFact[] {
  const reasons = new Set(
    [
      capabilities.setTitle,
      capabilities.setStatus,
      capabilities.setBody,
      capabilities.comment,
      capabilities.documents,
    ].flatMap((capability) => (capability.allowed ? [] : [capability.reason])),
  )
  return [...reasons].map((reason) => ({ label: 'Changes', value: reason }))
}

function taskFacts(detail: TaskScreenDetail, result: TaskScreenResult): TaskPageFact[] {
  const { task } = detail
  return [
    { label: 'Status', value: <StatusControl detail={detail} result={result} /> },
    { label: 'Project', value: <ProjectMark name={task.project} /> },
    ...(task.spaceName ? [{ label: 'Space', value: task.spaceName }] : []),
    { label: 'Assignee', value: task.assignee ?? 'Unassigned' },
    { label: 'Parent', value: task.parentKey ?? '—' },
    {
      label: 'Source',
      value: (
        <span className="inline-flex items-center gap-1.5">
          <SourceMark source={task.source} project={task.project} protocol={task.sourceProtocol} />
          {sourceLine(task)}
        </span>
      ),
    },
    { label: 'Updated', value: task.updatedAt ? relativeTime(task.updatedAt) : '—' },
    ...refusalFacts(detail.capabilities),
  ]
}

function taskDocs(detail: TaskScreenDetail): TaskPageDoc[] {
  return detail.documents.map((document) => ({
    id: document.id,
    label: document.label,
    title: document.title,
    role: document.role,
    updated: relativeTime(document.updatedAt),
    body: document.body,
    keyLine: [
      ...(document.role
        ? [{ key: 'role', content: <Badge tone="info">{document.role}</Badge> }]
        : []),
      {
        key: 'updated',
        icon: <CalendarDays size={14} aria-hidden />,
        content: `Updated ${relativeTime(document.updatedAt)}`,
      },
    ],
    facts: [
      { label: 'Document', value: document.label },
      ...(document.role ? [{ label: 'Role', value: document.role }] : []),
      { label: 'Version', value: document.version },
      { label: 'Updated', value: relativeTime(document.updatedAt) },
    ],
  }))
}

function taskSave(result: TaskScreenResult): TaskPageSave {
  const { saveDraft, setBody } = result.actions
  return {
    run: saveDraft.run,
    pending: saveDraft.pending,
    error: saveDraft.conflict ? null : (saveDraft.error?.message ?? null),
    refused: saveDraft.refused,
    conflict: saveDraft.conflict,
    async reload() {
      const fresh = await setBody.reload()
      return { title: fresh.task.title ?? fresh.task.key, body: fresh.task.body ?? '' }
    },
  }
}

function historyAction<T extends { error: { message: string } | null }>(action: T) {
  return { ...action, error: action.error?.message ?? null }
}

function useOpenVersions(
  taskKey: string,
  detail: TaskScreenDetail,
  openDoc: string | null,
): TaskPageVersions | undefined {
  const open = detail.documents.find((document) => document.id === openDoc)
  const keeps = open && keepsPreviousVersions(open.role) ? open : null
  const read = useDocumentVersions(
    taskKey,
    keeps ? { id: keeps.id, label: keeps.label, project: detail.task.project } : null,
  )
  if (!keeps) return undefined
  return {
    items: read.versions.map((item) => ({
      version: item.version,
      title: item.title,
      body: item.body,
      replaced: relativeTime(item.replacedAt),
      author: item.author,
    })),
    loading: read.loading,
    error: read.error,
    more: read.more,
  }
}

function LoadedTask({
  taskKey,
  detail,
  result,
  openDoc,
  onOpenDoc,
  onClose,
  list,
  onOpenTask,
}: {
  taskKey: string
  detail: TaskScreenDetail
  result: TaskScreenResult
  list?: ReactNode
  onOpenTask: (key: string, recordId: string) => void
  openDoc: string | null
  onOpenDoc: (id: string | null) => void
  onClose: () => void
}) {
  const { task } = detail
  const state = useTaskState(task.key, taskKey)
  const versions = useOpenVersions(taskKey, detail, openDoc)
  const { relations, failed: relationsFailed } = useTaskRelations(task.key, task.recordId, taskKey)
  // A related task is in the open task's space, which a hosted address carries before the key.
  const openRelated = (key: string, recordId: string) =>
    onOpenTask(`${taskKey.slice(0, taskKey.indexOf(':') + 1)}${key}`, recordId)
  return (
    <TaskPage
      crumbs={[
        { key: 'project', label: task.project ?? 'Unfiled' },
        { key: 'task', label: task.key },
      ]}
      title={task.title ?? task.key}
      body={task.body ?? ''}
      keyLine={[
        statusKeyItem(task),
        {
          key: 'assignee',
          icon: <UserRound size={14} aria-hidden />,
          content: task.assignee ?? 'Unassigned',
        },
        ...(task.updatedAt
          ? [
              {
                key: 'updated',
                icon: <CalendarDays size={14} aria-hidden />,
                content: `Updated ${relativeTime(task.updatedAt)}`,
              },
            ]
          : []),
      ]}
      details={taskFacts(detail, result)}
      figures={
        detail.measures ? (
          <TaskMeasures
            measures={detail.measures}
            hasRecordedTime={detail.measureCoverage?.hasRecordedTime ?? true}
          />
        ) : undefined
      }
      docs={taskDocs(detail)}
      state={
        <>
          <TaskRelationsTable relations={relations} failed={relationsFailed} onOpen={openRelated} />
          <TaskState items={state.items} failed={state.failed} />
        </>
      }
      sections={[
        ...(relations && hasRelations(relations)
          ? [{ id: 'task-relations', label: 'Related tasks' }]
          : []),
        ...taskStateSections(state.items),
        { id: 'task-history', label: 'History' },
      ]}
      list={list}
      taskId={task.recordId}
      relations={
        relations ? <TaskRelationsOutline relations={relations} onOpen={openRelated} /> : null
      }
      openDoc={openDoc}
      onOpenDoc={onOpenDoc}
      versions={versions}
      history={
        <TaskHistory
          id="task-history"
          entries={taskHistoryEntries(detail)}
          comment={historyAction(result.actions.comment)}
          editComment={historyAction(result.actions.editComment)}
          deleteComment={historyAction(result.actions.deleteComment)}
        />
      }
      save={taskSave(result)}
      onClose={onClose}
    />
  )
}

/** A task opened over the list it came from, as a full page; local and hosted differ only in data. */
export function TaskScreen({
  taskKey,
  result,
  openDoc,
  onOpenDoc,
  onClose,
  list,
  onOpenTask,
}: {
  taskKey: string
  result: TaskScreenResult
  list?: ReactNode
  onOpenTask: (key: string, recordId: string) => void
  openDoc: string | null
  onOpenDoc: (id: string | null) => void
  onClose: () => void
}) {
  const detail = result.detail
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      title={detail ? `${detail.task.key} ${detail.task.title ?? ''}`.trim() : taskKey}
      size="stage"
      variant="chromeless"
    >
      {detail ? (
        <LoadedTask
          taskKey={taskKey}
          detail={detail}
          result={result}
          openDoc={openDoc}
          onOpenDoc={onOpenDoc}
          onClose={onClose}
          list={list}
          onOpenTask={onOpenTask}
        />
      ) : (
        <DocumentSurface
          crumbs={[{ key: 'task', label: taskKey }]}
          title=""
          heading={() => null}
          headerActions={
            <IconButton size="sm" label="Close task" onClick={onClose}>
              <X />
            </IconButton>
          }
          error={result.error?.message ?? null}
          errorSubject="the task"
          body={result.error ? null : <EmptyState title="Loading task..." />}
        />
      )}
    </Dialog>
  )
}
