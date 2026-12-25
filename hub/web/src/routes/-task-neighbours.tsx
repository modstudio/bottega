import { useBoard } from '@bottega/hub-data/use-board'
import { useWindowState } from '@bottega/hub-data/window'
import { TaskNeighbours } from '@bottega/hub-views/task-page/task-neighbours'

/** Tasks in the same project and status as the open one, from the board's own read. */
export function BoardNeighbours({
  taskKey,
  onOpen,
}: {
  taskKey: string
  onOpen: (key: string, recordId?: string) => void
}) {
  const window = useWindowState()
  const cards = useBoard({ hours: window.hours, filters: window.filters }, false).data?.data.cards
  const current = cards?.find((card) => card.key === taskKey)
  if (!cards || !current) return null
  const near = cards.filter(
    (card) => card.project === current.project && card.statusCategory === current.statusCategory,
  )
  return (
    <TaskNeighbours
      label={`${current.statusCategory ?? 'Tasks'} in ${current.project ?? 'Unfiled'}`}
      tasks={near.map((card) => ({
        id: card.key,
        key: card.key,
        title: card.title ?? card.key,
        current: card.key === taskKey,
      }))}
      onOpen={(key) => onOpen(key, near.find((card) => card.key === key)?.recordId)}
    />
  )
}
