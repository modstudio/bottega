// concern: reconciler maintenance assembly
/** Collects machine maintenance reports that accompany a change-tree reconcile pass. */

import { projects } from '../project/project-read.ts'
import { registeredTemplateReclamationReports } from '../recipe/database-template-reclamation.ts'
import { reconcilePrepareCaches } from './prepare-cache-reclamation.ts'

/** Run registered project maintenance for one reconcile pass. */
export function reconcileMaintenance() {
  return [
    ...reconcilePrepareCaches(),
    ...registeredTemplateReclamationReports([...projects(), ...projects({ retired: true })]),
  ]
}
