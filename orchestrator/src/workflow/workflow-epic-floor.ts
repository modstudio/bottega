// concern: workflow epic floor
/** Purely selects the start floor and classifies recursive descendant completion. */

import { atPlannedStart, type WorkFlow } from './work-phase.ts'
import type { Floor, FloorKind } from './workflow-floor.ts'
import { descendantTaskKeys } from './workflow-task-tree.ts'

export type EpicTaskFact = {
  key: string
  parentKey: string | null
  status: string | null
  statusCategory: string | null
}

export function descendantTaskFacts(
  rootKey: string,
  tasks: readonly EpicTaskFact[],
): EpicTaskFact[] {
  const descendants = descendantTaskKeys(rootKey, tasks)
  return tasks.filter(({ key }) => descendants.has(key))
}

export function selectEpicStartFloors(
  floors: readonly Floor[],
  input: {
    workflow: string | null
    step?: string | null
    hasChildren: boolean
    flow?: WorkFlow
  },
): Floor[] {
  if (!atPlannedStart(input)) return [...floors]
  const unselected: FloorKind = input.hasChildren ? 'tracker-transition' : 'descendants-closed'
  return floors.filter(({ kind }) => kind !== unselected)
}
