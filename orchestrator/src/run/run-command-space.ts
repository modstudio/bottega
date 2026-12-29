// concern: CLI ownership of run identifiers
import type { Database } from 'bun:sqlite'
import { requestedSpace } from '../../../shared/command-space.ts'
import { db } from '../database/db.ts'
import { localRowCommandSpace } from '../record/local-row-command-space.ts'
import { resolveRunIdentifier } from './run-identifier.ts'

export async function checkRunCommandSpace(ids: Iterable<string>, database: Database = db()) {
  if (requestedSpace() === undefined) return
  const selection = await localRowCommandSpace(database)
  const owner = database.query<{ project_record_id: string | null }, [string]>(
    'SELECT project_record_id FROM run WHERE record_id=?',
  )
  for (const id of ids) {
    const row = owner.get(id)
    if (!row) throw new Error(`no run ${id}`)
    selection?.check(row.project_record_id)
  }
}

export async function checkedRunIdentifiers(
  inputs: readonly (string | number)[],
  database: Database = db(),
) {
  const ids: string[] = []
  function* resolve() {
    for (const input of inputs) {
      const id = resolveRunIdentifier(database, input)
      ids.push(id)
      yield id
    }
  }
  if (requestedSpace() === undefined) return [...resolve()]
  await checkRunCommandSpace(resolve(), database)
  return ids
}

export async function checkedRunIdentifier(input: string | number, database: Database = db()) {
  return (await checkedRunIdentifiers([input], database))[0]!
}
