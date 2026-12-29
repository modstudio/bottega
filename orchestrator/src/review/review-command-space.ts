// concern: review command ownership
import { requestedSpace } from '../../../shared/command-space.ts'
import { db } from '../database/db.ts'
import { projectAt } from '../project/projects.ts'
import { localRowCommandSpace } from '../record/local-row-command-space.ts'
import { checkCommandProjectSpace } from '../record/record-command-space.ts'
import { checkedRunIdentifiers } from '../run/run-command-space.ts'
import { resolveReviewCommandCwd } from './review-command-cwd.ts'
import { resolveReviewIdentifier } from './review-identifier.ts'

export async function checkReviewCommandTarget(command: string, args: string[], cwd?: string) {
  if (requestedSpace() === undefined) return
  switch (command) {
    case 'show':
    case 'triage':
    case 'complete':
    case 'amend': {
      if (args[0] === undefined) return
      const database = db()
      const id = resolveReviewIdentifier(database, args[0])
      const row = database
        .query<{ project_record_id: string | null }, [string]>(
          'SELECT project_record_id FROM review WHERE record_id=?',
        )
        .get(id)
      if (!row) throw new Error(`no review ${id}`)
      const space = await localRowCommandSpace(database)
      space?.check(row.project_record_id)
      return
    }
    case 'record':
      await checkedRunIdentifiers(args)
      return
    case 'read':
      await checkCommandProjectSpace(projectAt(resolveReviewCommandCwd(cwd)))
      return
    case 'project-record':
      if (cwd) await checkCommandProjectSpace(projectAt(cwd))
      return
  }
}

export async function reviewListCommandSpace(project?: string) {
  if (project) await checkCommandProjectSpace(project)
  return localRowCommandSpace()
}
