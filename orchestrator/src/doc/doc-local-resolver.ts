// concern: doc-local-resolver
/**
 * Resolves a local doc address to the one cached row it means. The local cache keys a doc by
 * space and address, so an address may hold a row per space; this module picks the row, or
 * refuses by name. It knows the owner rule and the remembered routes; it never writes.
 */

import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { projectRowByName } from '../project/projects.ts'
import { cachedProjectSpace, personalRecordSpace } from '../project-space-cache.ts'
import { recordCacheAddressOwner } from '../record/record-cache-ownership.ts'
import { docWriteProjectName } from './doc-write-allowed.ts'

export type LocalDocAddress = {
  scope: string
  subject: string | null
  owner: string | null
  slug: string
}

export type LocalDocRowAtAddress = { record_id: string; space_id: string | null }

export type LocalDocChoice =
  | { kind: 'none' }
  | { kind: 'row'; recordId: string }
  | { kind: 'refused'; message: string }

const addressText = (address: LocalDocAddress): string =>
  `${address.scope}/${address.subject ?? '_'}/${address.slug}`

/**
 * Prefer the row stored in the address's owner space; otherwise accept the only row at the
 * address; refuse when rows sit in two spaces and none is the owner space.
 */
export function chooseLocalDocRow(
  address: LocalDocAddress,
  ownerSpaceId: string | null,
  rows: readonly LocalDocRowAtAddress[],
): LocalDocChoice {
  if (rows.length === 0) return { kind: 'none' }
  const owned = ownerSpaceId ? rows.find((row) => row.space_id === ownerSpaceId) : undefined
  if (owned) return { kind: 'row', recordId: owned.record_id }
  if (rows.length === 1) return { kind: 'row', recordId: rows[0]!.record_id }
  const spaces = rows.map((row) => row.space_id ?? '(local)').join(', ')
  const owner = ownerSpaceId ?? 'undetermined'
  return {
    kind: 'refused',
    message: `doc ${addressText(address)} exists in several spaces (${spaces}) and none is its owner space (${owner}); run \`${PLATFORM_SLUG} record doc-owners\` to list them`,
  }
}

/** The owner space of an address from remembered facts only, or null when it cannot be told. */
function localDocOwnerSpace(
  database: Database,
  address: Pick<LocalDocAddress, 'scope' | 'subject'>,
): string | null {
  const project = docWriteProjectName(address.scope, address.subject)
  const registered = project !== null && projectRowByName(project, database) !== null
  return recordCacheAddressOwner({
    scope: address.scope,
    subject: address.subject,
    personalSpaceId: personalRecordSpace(database),
    projectSpaces: new Map(registered ? [[project, cachedProjectSpace(database, project)]] : []),
  })
}

function resolveLocalDoc(database: Database, address: LocalDocAddress): LocalDocChoice {
  const rows = database
    .query<LocalDocRowAtAddress, [string, string | null, string | null, string]>(
      'SELECT record_id, space_id FROM doc WHERE scope=? AND subject IS ? AND owner IS ? AND slug=? ORDER BY record_id',
    )
    .all(address.scope, address.subject, address.owner, address.slug)
  return chooseLocalDocRow(address, localDocOwnerSpace(database, address), rows)
}

/** The record id of the doc an address means, null when none is cached; refuses by name when ambiguous. */
export function localDocRecordId(database: Database, address: LocalDocAddress): string | null {
  const choice = resolveLocalDoc(database, address)
  if (choice.kind === 'refused') throw new Error(choice.message)
  return choice.kind === 'row' ? choice.recordId : null
}

/** A hosted CLI write may mirror only the row the local commit would address. */
export function canMirrorHostedDoc(
  database: Database,
  address: LocalDocAddress,
  recordId: string,
): boolean {
  const choice = resolveLocalDoc(database, address)
  return choice.kind === 'row' && choice.recordId === recordId
}
