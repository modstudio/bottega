import { type ContentsItem, ContentsList } from '../contents-list/contents-list.tsx'
import { taskRailStyles } from './task-rail.styles.ts'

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

/** Where the task sits, parent above and subtasks below, then the tasks its text names. */
export function TaskRelations({
  relations,
  onOpen,
}: {
  relations: TaskRelationSet
  onOpen: (key: string, recordId: string) => void
}) {
  const { ancestors, current, children, mentioned } = relations
  const item = (task: RelationTask, role: string, nested?: ContentsItem[]): ContentsItem => ({
    id: task.recordId,
    current: task.recordId === current.recordId,
    ...(task.recordId === current.recordId
      ? {}
      : { onSelect: () => onOpen(task.key, task.recordId) }),
    ...(nested?.length ? { children: nested } : {}),
    label: (
      <span className={taskRailStyles().neighbour()} title={task.title ?? task.key}>
        <span className={taskRailStyles().neighbourKey()}>
          {[role, task.key, task.statusCategory].filter(Boolean).join(' · ')}
        </span>
        <span className={taskRailStyles().neighbourTitle()}>{task.title}</span>
      </span>
    ),
  })
  const own = item(
    current,
    'This task',
    children.map((child) => item(child, '')),
  )
  const tree = [...ancestors].reverse().reduce((below, parent) => item(parent, '', [below]), own)
  return (
    <>
      {ancestors.length || children.length ? (
        <ContentsList label="Hierarchy" items={[tree]} />
      ) : null}
      <ContentsList label="Mentioned" items={mentioned.map((task) => item(task, ''))} />
    </>
  )
}
