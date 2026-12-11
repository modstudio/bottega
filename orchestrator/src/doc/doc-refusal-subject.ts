// concern: doc-refusal-subject
/** Names the subject a doc refusal records when an override passes it. Knows the scope/subject/slug identity; must not read the store. */

/** The refusal subject of one doc write, so every doc refusal names the same identity. */
export function docRefusalSubject(input: {
  scope: string
  subject?: string | null
  slug: string
}): {
  kind: 'doc'
  id: string
} {
  return { kind: 'doc', id: `${input.scope}/${input.subject ?? '_'}/${input.slug}` }
}
