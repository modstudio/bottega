// concern: named project command ownership
/** Applies the typed-space owner rule before a registered-project verb can read or write its data. */
import { requestedSpace } from '../../../shared/command-space.ts'
import { checkCommandProjectSpace } from '../record/record-command-space.ts'
import { projectRowByName } from './project-read.ts'

const namedOwnerVerbs = new Set([
  'relink',
  'remove',
  'retire',
  'purge',
  'select-profile',
  'migrate-create',
])

export async function checkProjectCommandOwner(verb: string, name: string | undefined) {
  if (requestedSpace() === undefined || !namedOwnerVerbs.has(verb)) return
  await checkCommandProjectSpace(name ? projectRowByName(name) : null)
}
