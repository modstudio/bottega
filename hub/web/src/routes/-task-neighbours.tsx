import { useBoard } from '@bottega/hub-data/use-board'
import { useWindowState } from '@bottega/hub-data/window'
import { TaskNeighbours } from '@bottega/hub-views/task-page/task-neighbours'
import { useRef } from 'react'

const STATUS_GROUPS = [
  ['review', 'Review'],
  ['active', 'Active'],
  ['open', 'Queued'],
  ['done', 'Done'],
] as const

/** The board's tasks for the project the page was opened in, fixed while moving between tasks. */
export function BoardNeighbours({
  taskKey,
  onOpen,
}: {
  taskKey: string
  onOpen: (key: string, recordId?: string) => void
}) {
  const window = useWindowState()
  const cards = useBoard({ hours: window.hours, filters: window.filters }, false).data?.data.cards
  const project = useRef<string | null>(null)
  // A task that is not on the board, such as a long-finished one, still belongs to the
  // project its key names.
  const prefix = taskKey.slice(0, taskKey.indexOf('-') + 1)
  project.current ??=
    (
      cards?.find((card) => card.key === taskKey) ??
      cards?.find((card) => card.key.startsWith(prefix))
    )?.project ?? null
  if (!cards) return null
  const near = project.current ? cards.filter((card) => card.project === project.current) : cards
  return (
    <TaskNeighbours
      label={project.current ?? 'Board'}
      groups={STATUS_GROUPS.map(([status, label]) => ({
        label,
        tasks: near
          .filter((card) => card.statusCategory === status)
          .map((card) => ({
            key: card.key,
            title: card.title ?? card.key,
            current: card.key === taskKey,
          })),
      }))}
      onOpen={(key) => onOpen(key, near.find((card) => card.key === key)?.recordId)}
    />
  )
}
