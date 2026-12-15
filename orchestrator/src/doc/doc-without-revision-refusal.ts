// concern: doc-without-revision-refusal
/** Knows the refusal for a stored document that has no revision; it does not know which command found it. */
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { refusal } from '../../../shared/refusal.ts'
import { RefusalError } from '../refusal-error.ts'

type DocIdentity = { scope: string; subject: string | null; slug: string }

/** The refusal for a document with no revision; `refused` names what the caller declined to do. */
export function docWithoutRevisionRefusal(doc: DocIdentity, refused: string): RefusalError {
  return new RefusalError(
    refusal(
      'doc.without-revision',
      `doc ${doc.scope}/${doc.subject ?? '_'}/${doc.slug} has no revision; refusing ${refused}`,
      {
        kind: 'edit',
        text: `give the doc a revision by writing it again with \`${PLATFORM_SLUG} doc set --scope ${doc.scope}${doc.subject ? ` --subject ${doc.subject}` : ''} ${doc.slug} --file <body file>\``,
      },
    ),
  )
}
