import { relativeTime } from '@bottega/hub-util/format'
import {
  type ContextItemKind,
  survivesBulkRemoval,
} from '../../../../shared/context-item-vocabulary.ts'
import { Markdown } from '../markdown/markdown.tsx'
import { taskStateStyles } from './task-state.styles.ts'

export type TaskStateItem = {
  id: string
  kind: ContextItemKind
  body: string
  updatedAt: string
}

const LABELS: Record<ContextItemKind, string> = {
  ruling: 'You',
  position: 'Agent',
  fact: 'Fact',
  pointer: 'Pointer',
  handoff: 'Handoff',
}

function Items({ items }: { items: readonly TaskStateItem[] }) {
  return (
    <ul className={taskStateStyles().list()}>
      {items.map((item) => (
        <li key={item.id} className={taskStateStyles().item()}>
          <span className={taskStateStyles().meta()}>
            <span className={taskStateStyles().who()}>{LABELS[item.kind]}</span>
            <time dateTime={item.updatedAt}>{relativeTime(item.updatedAt)}</time>
          </span>
          <Markdown content={item.body} />
        </li>
      ))}
    </ul>
  )
}

/** The sections the items fill, for the page's contents list. */
export function taskStateSections(items: readonly TaskStateItem[]) {
  return [
    ...(items.some(survivesBulkRemoval) ? [{ id: 'task-decisions', label: 'Decisions' }] : []),
    ...(items.some((item) => !survivesBulkRemoval(item))
      ? [{ id: 'task-working-state', label: 'Working state' }]
      : []),
  ]
}

/** A task's lasting decisions, then what is only true while it is being worked on. */
export function TaskState({
  items,
  failed,
}: {
  items: readonly TaskStateItem[]
  /** The read failed, which must not look like a task with nothing recorded. */
  failed?: boolean
}) {
  const newest = [...items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  const decisions = newest.filter(survivesBulkRemoval)
  const working = newest.filter((item) => !survivesBulkRemoval(item))
  if (failed && !items.length)
    return (
      <p className={taskStateStyles().failed()}>
        Decisions and working state could not be read. Reload the page to try again.
      </p>
    )
  if (!items.length) return null
  return (
    <div className={taskStateStyles().root()}>
      {decisions.length ? (
        <section id="task-decisions" aria-label="Decisions" className={taskStateStyles().section()}>
          <h2 className={taskStateStyles().heading()}>Decisions</h2>
          <Items items={decisions} />
        </section>
      ) : null}
      {working.length ? (
        <section
          id="task-working-state"
          aria-label="Working state"
          className={taskStateStyles().working()}
        >
          <h2 className={taskStateStyles().heading()}>Working state</h2>
          <p className={taskStateStyles().note()}>Temporary. Cleared when the task closes.</p>
          <Items items={working} />
        </section>
      ) : null}
    </div>
  )
}
