// concern: pull-request merge project configuration
/** Owns the refusal for a project that cannot declare merge proof. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { type Refusal, refusal } from '../../../shared/refusal.ts'
import type { ProjectSettings } from '../project/project-settings.ts'

type MergeProject = {
  name: string
  settings: Pick<ProjectSettings, 'trunk' | 'release'>
}

export type MergeProjectConfiguration =
  | { landingBranch: string; release: NonNullable<ProjectSettings['release']> }
  | { refusal: Refusal }

export function mergeProjectConfiguration(project: MergeProject): MergeProjectConfiguration {
  const landingBranch = project.settings.trunk?.trim()
  const release = project.settings.release
  if (landingBranch && release) return { landingBranch, release }
  return {
    refusal: refusal(
      'pull-request.merge-project-unconfigured',
      `project ${project.name} has no landing branch and release policy`,
      {
        kind: 'edit',
        text: `${PLATFORM_SLUG} project set ${project.name} --settings '<settings with trunk and release>'`,
      },
    ),
  }
}
