// concern: pull-request merge project configuration
/** Owns the refusal for a project that cannot declare merge proof. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { type Refusal, refusal } from '../../../shared/refusal.ts'

export function mergeProjectConfigurationRefusal(projectName: string): Refusal {
  return refusal(
    'pull-request.merge-project-unconfigured',
    `project ${projectName} has no landing branch and release policy`,
    {
      kind: 'edit',
      text: `${PLATFORM_SLUG} project set ${projectName} --settings '<settings with trunk and release>'`,
    },
  )
}
