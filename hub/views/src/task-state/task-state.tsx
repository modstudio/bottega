import { relativeTime } from '@bottega/hub-util/format'
import { Markdown } from '../markdown/markdown.tsx'
import { taskStateStyles } from './task-state.styles.ts'

export type TaskStateItem = {
  id: string
  kind: 'ruling' | 'position' | 'fact' | 'pointer'
  body: string
  updatedAt: string
}

const LABELS: Record<TaskStateItem['kind'], string> = {
  ruling: 'You',
  position: 'Agent',
  fact: 'Fact',
  pointer: 'Pointer',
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
  const has = (...kinds: TaskStateItem['kind'][]) => items.some((item) => kinds.includes(item.kind))
  return [
    ...(has('ruling', 'position') ? [{ id: 'task-decisions', label: 'Decisions' }] : []),
    ...(has('fact', 'pointer') ? [{ id: 'task-working-state', label: 'Working state' }] : []),
  ]
}

/** A task's lasting decisions, then what is only true while it is being worked on. */
export function TaskState({ items }: { items: readonly TaskStateItem[] }) {
  const newest = [...items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  const decisions = newest.filter((item) => item.kind === 'ruling' || item.kind === 'position')
  const working = newest.filter((item) => item.kind === 'fact' || item.kind === 'pointer')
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
