// concern: doc-write-refusals
/** Knows the refusals for a document write aimed at a --cwd the document cannot use: no project, another project, or not a worktree of its project; it must not know trees, stores, projects or commands. */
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

/** The refusal for a --cwd given for a document that has no project. */
export function docWriteCwdNoProjectRefusal(): RefusalError {
  return new RefusalError(
    refusal('doc.cwd-no-project', 'refusing --cwd: this document has no project', {
      kind: 'edit',
      text: 'omit --cwd; a document with no project is written from the main store',
    }),
  )
}

/** The refusal for a --cwd that belongs to a project other than the document's. */
export function docWriteCwdOtherProjectRefusal(
  otherName: string,
  projectName: string,
): RefusalError {
  return new RefusalError(
    refusal(
      'doc.cwd-other-project',
      `refusing --cwd for project ${otherName}: document project is ${projectName}`,
      { kind: 'edit', text: `pass --cwd for a worktree of project ${projectName}` },
    ),
  )
}
