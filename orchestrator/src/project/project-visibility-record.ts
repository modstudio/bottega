// concern: project visibility record
/** Verifies a project's declared visibility against its forge and records the verified repository. */

import type { ForgeVisibilityLookup } from './project-visibility.ts'
import { assertRegisterVisibility, type Project } from './projects.ts'

export function writesVisibility(patch: Record<string, unknown> | undefined): boolean {
  return Boolean(patch && Object.hasOwn(patch, 'visibility'))
}

export function verifyAndRecordVisibility(
  candidate: Project,
  lookup?: ForgeVisibilityLookup,
): void {
  const repository = assertRegisterVisibility(candidate, lookup)
  if (repository) candidate.settings.visibilityRepository = repository
}

export function verifyWrittenVisibility(
  patch: Record<string, unknown> | undefined,
  candidate: Project,
  lookup?: ForgeVisibilityLookup,
): void {
  if (writesVisibility(patch)) verifyAndRecordVisibility(candidate, lookup)
}
