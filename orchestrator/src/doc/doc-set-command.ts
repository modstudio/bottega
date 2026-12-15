// concern: doc set command policy
/** Names doc-set requirements without knowing command parsing, stores, or presentation. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'

export const DOC_SET_COMMAND = `${PLATFORM_SLUG} doc set <slug> --scope S [--subject X] [--cwd PATH] --title T [--audience A] --reason TEXT [--expect REVISION] (--file F | body on stdin)`

type DocSetArgumentInput = {
  slug?: string
  scope?: string
  title?: string
  reason?: string
  creating?: boolean
  article?: boolean
  audience?: string
}

export function missingDocSetArguments(input: DocSetArgumentInput): string[] {
  return [
    !input.slug ? 'slug' : null,
    !input.scope ? '--scope' : null,
    input.creating !== false && input.title === undefined ? '--title' : null,
    input.creating !== false && input.article && input.audience === undefined
      ? '--audience'
      : null,
    !input.reason?.trim() ? '--reason' : null,
  ].filter((value): value is string => value !== null)
}

export function docSetArgumentRefusal(
  input: DocSetArgumentInput,
  phase: 'address' | 'write',
): string | null {
  const missing = missingDocSetArguments(input)
  if (phase === 'address' && !missing.some((value) => value === 'slug' || value === '--scope'))
    return null
  return missing.length
    ? `missing required arguments: ${missing.join(', ')}\nrun: ${DOC_SET_COMMAND}`
    : null
}

export function effectiveDocSetTitle(requested: string | undefined, stored: string | undefined) {
  return requested ?? stored
}
