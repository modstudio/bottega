import { IconButton } from '@bottega/hub-ui/button'
import { Input } from '@bottega/hub-ui/field/input'
import { ChevronDown, ChevronUp } from 'lucide-react'
import { useEffect, useState } from 'react'
import { ContentsList } from '../contents-list/contents-list.tsx'
import { useLeaveGuard } from './leave-guard.ts'
import { taskNeighboursStyles } from './task-neighbours.styles.ts'

type TaskNeighbour = { key: string; title: string; current: boolean }
export type TaskNeighbourGroup = { label: string; tasks: readonly TaskNeighbour[] }

const matching = (groups: readonly TaskNeighbourGroup[], query: string) => {
  const wanted = query.trim().toLowerCase()
  return groups
    .map((group) => ({
      label: group.label,
      tasks: group.tasks.filter((task) =>
        `${task.key} ${task.title}`.toLowerCase().includes(wanted),
      ),
    }))
    .filter((group) => group.tasks.length)
}

/**
 * The tasks of the list the page was opened from, grouped by status. It stays put while moving
 * through it, whether or not the open task is one of them.
 */
export function TaskNeighbours({
  label,
  groups,
  onOpen,
}: {
  label: string
  groups: readonly TaskNeighbourGroup[]
  onOpen: (key: string) => void
}) {
  const leave = useLeaveGuard()
  const [query, setQuery] = useState('')
  const shown = matching(groups, query)
  const tasks = shown.flatMap((group) => group.tasks)
  const at = tasks.findIndex((task) => task.current)
  const previous = at > 0 ? tasks[at - 1] : undefined
  const next = tasks[at + 1]
  const open = (key: string | undefined) => {
    if (key) leave(() => onOpen(key))
  }
  useEffect(() => {
    const step = (event: KeyboardEvent) => {
      if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return
      const task = event.key === 'ArrowUp' ? previous : next
      event.preventDefault()
      if (task) leave(() => onOpen(task.key))
    }
    window.addEventListener('keydown', step)
    return () => window.removeEventListener('keydown', step)
  }, [previous, next, leave, onOpen])
  return (
    <>
      <div className={taskNeighboursStyles().listHead()}>
        <span className={taskNeighboursStyles().listTitle()}>
          {label} · {tasks.length}
        </span>
        <IconButton
          size="sm"
          label="Previous task (Alt+Up)"
          disabled={!previous}
          onClick={() => open(previous?.key)}
        >
          <ChevronUp />
        </IconButton>
        <IconButton
          size="sm"
          label="Next task (Alt+Down)"
          disabled={!next}
          onClick={() => open(next?.key)}
        >
          <ChevronDown />
        </IconButton>
      </div>
      <div className={taskNeighboursStyles().listBody()}>
        <Input
          size="sm"
          aria-label="Filter tasks"
          placeholder="Filter tasks…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        {shown.map((group) => (
          <ContentsList
            key={group.label}
            label={`${group.label} · ${group.tasks.length}`}
            items={group.tasks.map((task) => ({
              id: task.key,
              current: task.current,
              onSelect: () => open(task.key),
              label: (
                <span className={taskNeighboursStyles().neighbour()} title={task.title}>
                  <span className={taskNeighboursStyles().neighbourKey()}>{task.key}</span>
                  <span className={taskNeighboursStyles().neighbourTitle()}>{task.title}</span>
                </span>
              ),
            }))}
          />
        ))}
        {tasks.length ? null : <p className={taskNeighboursStyles().nothing()}>No tasks match.</p>}
      </div>
    </>
  )
}
