// concern: document command space
/** Applies typed-space selection to document commands before their reads or writes. */

import { requestedSpace } from '../../../shared/command-space.ts'
import type { DocAudience } from '../../../shared/docs.ts'
import { hasRecordIdShape } from '../../../shared/record-id.ts'
import { projectByName } from '../project/projects.ts'
import { recordApiClient } from '../record/record-api-client.ts'
import { checkCommandProjectSpace, explicitCommandSpace } from '../record/record-command-space.ts'
import { recordMemberships } from '../record/record-space.ts'
import {
  readDoc as authoritativeDoc,
  readDocForAudience as authoritativeDocForAudience,
  type DocWriteSpace,
  docForAudience,
  readDocForWrite,
  readDocs,
  readSelectedDocTarget,
} from './doc-authoritative-read.ts'
import { exportDocFiles } from './doc-files.ts'
import { isMissingHostedDoc } from './doc-hosted-client.ts'
import { docWriteProjectName } from './doc-write-allowed.ts'
import { exportDocs, importDocs } from './docs.ts'

export async function documentListSpace(scope?: string, subject?: string | null) {
  const selected = await explicitCommandSpace()
  const project = scope && docWriteProjectName(scope, subject ?? null)
  if (selected && project) await checkCommandProjectSpace(project)
  return selected
}

export async function documentMultiScopeListSpace(scopes: string[], subject?: string | null) {
  const selected = await typedDocumentSpace()
  if (selected && subject && scopes.some((scope) => docWriteProjectName(scope, subject))) {
    const project = projectByName(subject)
    if (project) await checkCommandProjectSpace(project)
  }
  return selected
}

export async function documentCommandTarget(
  scope: string,
  subject: string | null | undefined,
  slug: string,
  owner: string | null,
  selected: DocWriteSpace | undefined,
  operation?: 'create' | 'history',
) {
  if (!selected) return readDocForWrite(scope, subject, slug, owner)
  const includeDeleted = operation === 'history'
  const target = await readSelectedDocTarget(scope, subject, slug, owner, selected, includeDeleted)
  if (target.doc) return target
  const { memberships } = await recordMemberships()
  for (const space of memberships) {
    if (space.spaceId === selected.spaceId) continue
    if ((await readSelectedDocTarget(scope, subject, slug, owner, space, includeDeleted)).doc)
      throw new Error(
        `document ${scope}/${subject ?? '_'}/${slug} belongs to space ${space.slug}; retry with --space ${space.slug}`,
      )
  }
  const project = docWriteProjectName(scope, subject ?? null)
  if (operation === 'create' && project) await checkCommandProjectSpace(project)
  return target
}

export function typedDocumentSpace() {
  return explicitCommandSpace(null, requestedSpace())
}

export async function transferCommandDocs(
  sub: 'export' | 'import',
  dir: string,
  context: { reason: string; author?: string },
) {
  const space = await typedDocumentSpace()
  if (sub === 'import')
    return importDocs(
      dir,
      context,
      space ? { space, verifyProject: checkCommandProjectSpace } : undefined,
    )
  const count = space ? exportDocFiles(dir, await readDocs({}, undefined, space)) : exportDocs(dir)
  return { count, writeWarnings: [] }
}

export async function checkOtherDocOrderSpace(
  scope: string,
  subject: string | null,
  reference: string,
  selected: DocWriteSpace,
) {
  if (!hasRecordIdShape(reference)) {
    await documentCommandTarget(scope, subject, reference, null, selected)
    return
  }
  const id = reference.toLowerCase()
  const { memberships } = await recordMemberships()
  const client = recordApiClient()
  for (const space of memberships) {
    if (space.spaceId === selected.spaceId) continue
    const row = await client.getDoc(id, { destinationSpaceId: space.spaceId }).catch((error) => {
      if (isMissingHostedDoc(error)) return null
      throw error
    })
    if (row?.scope === scope && (row.subject ?? null) === subject && row.spaceId === space.spaceId)
      throw new Error(
        `document ${id} belongs to space ${space.slug}; retry with --space ${space.slug}`,
      )
  }
}

export async function readCommandDoc(
  address: { scope: string; subject: string | null | undefined; owner: string | null },
  slug: string,
  audience: DocAudience | undefined,
  selected?: DocWriteSpace,
) {
  if (selected) {
    const { doc } = await documentCommandTarget(
      address.scope,
      address.subject,
      slug,
      address.owner,
      selected,
    )
    return doc && audience
      ? docForAudience(doc, audience, `${doc.scope}/${doc.subject ?? '_'}/${slug}`)
      : doc
  }
  return audience
    ? authoritativeDocForAudience(address.scope, address.subject, slug, audience, address.owner)
    : authoritativeDoc(address.scope, address.subject, slug, address.owner)
}
