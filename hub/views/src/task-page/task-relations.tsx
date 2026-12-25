import { Badge } from '@bottega/hub-ui/badge'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@bottega/hub-ui/table'
import { TASK_STATUSES } from '../../../../shared/tracker-status-category.ts'
import { type ContentsItem, ContentsList } from '../contents-list/contents-list.tsx'
import { taskStatusLook } from '../status-look/task-status.ts'
import { useLeaveGuard } from './leave-guard.ts'
import { taskRelationsStyles } from './task-relations.styles.ts'

export type RelationTask = {
  key: string
  recordId: string
  title: string | null
  statusCategory: string | null
}

export type TaskRelationSet = {
  ancestors: readonly RelationTask[]
  current: RelationTask
  children: readonly RelationTask[]
  mentioned: readonly RelationTask[]
}

type OpenTask = (key: string, recordId: string) => void

const dotStatus = (value: string | null) =>
  TASK_STATUSES.find((status) => status === value) ?? 'open'

const rowsOf = ({ ancestors, children, mentioned }: TaskRelationSet) => [
  ...ancestors.map((task) => ({ task, relation: 'Parent' })),
  ...children.map((task) => ({ task, relation: 'Subtask' })),
  ...mentioned.map((task) => ({ task, relation: 'Mentioned' })),
]

export const hasRelations = (relations: TaskRelationSet) => rowsOf(relations).length > 0

/** Every related task with its title and status. */
export function TaskRelationsTable({
  relations,
  failed,
  onOpen,
}: {
  relations?: TaskRelationSet | undefined
  /** The read failed, which must not look like a task with no relatives. */
  failed?: boolean
  onOpen: OpenTask
}) {
  const leave = useLeaveGuard()
  if (failed && !relations)
    return <p className={taskRelationsStyles().failed()}>Related tasks could not be read.</p>
  if (!relations) return null
  const rows = rowsOf(relations)
  if (!rows.length) return null
  const { children } = relations
  const done = children.filter((task) => task.statusCategory === 'done').length
  return (
    <section
      id="task-relations"
      aria-label="Related tasks"
      className={taskRelationsStyles().section()}
    >
      <div className={taskRelationsStyles().head()}>
        <h2 className={taskRelationsStyles().title()}>Related tasks</h2>
        {children.length ? (
          <span className={taskRelationsStyles().summary()}>
            {done} of {children.length} subtasks done
          </span>
        ) : null}
      </div>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Relation</TableHead>
            <TableHead>Task</TableHead>
            <TableHead>Title</TableHead>
            <TableHead>Status</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map(({ task, relation }) => (
            <TableRow
              key={task.recordId}
              interactive
              onClick={() => leave(() => onOpen(task.key, task.recordId))}
            >
              <TableCell muted nowrap>
                {relation}
              </TableCell>
              <TableCell nowrap>
                <button type="button" className={taskRelationsStyles().key()}>
                  {task.key}
                </button>
              </TableCell>
              <TableCell>{task.title}</TableCell>
              <TableCell nowrap>
                <Badge tone={taskStatusLook(task.statusCategory ?? 'open').tone}>
                  {task.statusCategory ?? 'open'}
                </Badge>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </section>
  )
}

/** The same tasks, a line each: the hierarchy as a tree, then the tasks the text names. */
export function TaskRelationsOutline({
  relations,
  onOpen,
}: {
  relations: TaskRelationSet
  onOpen: OpenTask
}) {
  const { ancestors, current, children, mentioned } = relations
  const leave = useLeaveGuard()
  const item = (task: RelationTask, nested?: ContentsItem[]): ContentsItem => {
    const here = task.recordId === current.recordId
    return {
      id: task.recordId,
      current: here,
      ...(here ? {} : { onSelect: () => leave(() => onOpen(task.key, task.recordId)) }),
      ...(nested?.length ? { children: nested } : {}),
      label: (
        <span
          className={taskRelationsStyles({ status: dotStatus(task.statusCategory) }).line()}
          title={`${task.title ?? task.key} (${task.statusCategory ?? 'open'})`}
        >
          <span
            className={taskRelationsStyles({ status: dotStatus(task.statusCategory) }).dot()}
            aria-hidden
          />
          <span
            className={taskRelationsStyles({ status: dotStatus(task.statusCategory) }).lineKey()}
          >
            {task.key}
          </span>
          <span
            className={taskRelationsStyles({ status: dotStatus(task.statusCategory) }).lineTitle()}
          >
            {here ? 'This task' : task.title}
          </span>
        </span>
      ),
    }
  }
  const own = item(
    current,
    children.map((child) => item(child)),
  )
  const tree = [...ancestors].reverse().reduce((below, parent) => item(parent, [below]), own)
  return (
    <>
      {ancestors.length || children.length ? (
        <ContentsList label="Hierarchy" items={[tree]} />
      ) : null}
      <ContentsList label="Mentioned" items={mentioned.map((task) => item(task))} />
    </>
  )
}
