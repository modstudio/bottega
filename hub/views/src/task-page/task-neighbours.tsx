import { ContentsList } from '../contents-list/contents-list.tsx'
import { taskRailStyles } from './task-rail.styles.ts'

export type TaskNeighbour = { id: string; key: string; title: string; current: boolean }

/** The tasks beside this one, so moving between them does not mean closing the page. */
export function TaskNeighbours({
  label,
  tasks,
  onOpen,
}: {
  label: string
  tasks: readonly TaskNeighbour[]
  onOpen: (id: string) => void
}) {
  return (
    <>
      <div className={taskRailStyles().listHead()}>{label}</div>
      <div className={taskRailStyles().listBody()}>
        <ContentsList
          label=""
          items={tasks.map((task) => ({
            id: task.id,
            current: task.current,
            onSelect: () => onOpen(task.id),
            label: (
              <span className={taskRailStyles().neighbour()} title={task.title}>
                <span className={taskRailStyles().neighbourKey()}>{task.key}</span>
                <span className={taskRailStyles().neighbourTitle()}>{task.title}</span>
              </span>
            ),
          }))}
        />
      </div>
    </>
  )
}
