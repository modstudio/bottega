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
  const styles = taskStateStyles()
  return (
    <ul className={styles.list()}>
      {items.map((item) => (
        <li key={item.id} className={styles.item()}>
          <span className={styles.meta()}>
            <span className={styles.who()}>{LABELS[item.kind]}</span>
            <time dateTime={item.updatedAt}>{relativeTime(item.updatedAt)}</time>
          </span>
          <Markdown content={item.body} />
        </li>
      ))}
    </ul>
  )
}

/** A task's lasting decisions, then what is only true while it is being worked on. */
export function TaskState({ items }: { items: readonly TaskStateItem[] }) {
  const styles = taskStateStyles()
  const newest = [...items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  const decisions = newest.filter((item) => item.kind === 'ruling' || item.kind === 'position')
  const working = newest.filter((item) => item.kind === 'fact' || item.kind === 'pointer')
  if (!items.length) return null
  return (
    <div className={styles.root()}>
      {decisions.length ? (
        <section aria-label="Decisions">
          <h2 className={styles.heading()}>Decisions</h2>
          <Items items={decisions} />
        </section>
      ) : null}
      {working.length ? (
        <section aria-label="Working state" className={styles.working()}>
          <h2 className={styles.heading()}>Working state</h2>
          <p className={styles.note()}>Temporary. Cleared when the task closes.</p>
          <Items items={working} />
        </section>
      ) : null}
    </div>
  )
}
