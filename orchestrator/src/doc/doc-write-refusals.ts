// concern: doc-write-refusals
/** Knows the refusal for a document write aimed at a --cwd that is not a worktree of the document's project; it must not know trees, stores, projects or commands. */
import { refusal } from '../../../shared/refusal.ts'
import { RefusalError } from '../refusal-error.ts'

/** The refusal for a --cwd that is not a worktree of the document's project. */
export function docWriteCwdNotWorktreeRefusal(cwd: string, projectName: string): RefusalError {
  return new RefusalError(
    refusal(
      'doc.cwd-not-project-worktree',
      `refusing --cwd ${cwd}: it is not a worktree of project ${projectName}`,
      { kind: 'edit', text: `pass --cwd for an existing worktree of project ${projectName}` },
    ),
  )
}
