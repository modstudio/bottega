// concern: hosted task-flow transaction adapter
/** Keeps local transactions free of hosted task-flow table access after a record write. */

import type { Database } from 'bun:sqlite'
/** Hosted mode returns record results without touching local task-flow tables. */
export function hostedTaskFlowLocalStore(_database: Database) {
  return {
    retireStageIdentity: () => {},
    cacheAdoptedFlow: () => {
      throw new Error('hosted task flows are not cached locally')
    },
    relinkProjectReferences: (_fromProjectRecordId: string, _toProjectRecordId: string) => ({
      task_flow: 0,
      workflow_cursor: 0,
    }),
    renameStageProject: (_oldProject: string, _newProject: string) => {},
  }
}
