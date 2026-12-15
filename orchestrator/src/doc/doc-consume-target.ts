// concern: document consume target resolution
/** Resolves an omitted consume subject through the same authoritative read on every surface. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  type Doc,
  type DocWriteSpace,
  type DocWriteTarget,
  readDoc,
  readDocForWrite,
} from './doc-authoritative-read.ts'

export async function resolveConsumeDocTarget(
  scope: string,
  requestedSubject: string | null | undefined,
  slug: string,
  selectedSpace?: DocWriteSpace,
): Promise<DocWriteTarget> {
  let subject = requestedSubject
  if (subject === undefined) {
    let resolved: Doc | null
    try {
      resolved = await readDoc(scope, undefined, slug, null, {
        refuseSpaceDuplicates: true,
        selectedSpace,
      })
    } catch (error) {
      if (error instanceof Error && error.message.endsWith('; pass subject')) {
        throw new Error(
          error.message.replace('; pass subject', '; pass --subject <one of the named values>'),
        )
      }
      throw error
    }
    if (!resolved) {
      throw new Error(
        `cannot resolve ${scope}/_/${slug}; pass --subject <value> shown by '${PLATFORM_SLUG} doc list --scope ${scope}'`,
      )
    }
    subject = resolved.subject
  }
  return readDocForWrite(scope, subject, slug, null, selectedSpace)
}
