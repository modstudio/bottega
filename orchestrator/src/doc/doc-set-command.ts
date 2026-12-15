// concern: doc set command policy
/** Names doc-set requirements without knowing command parsing, stores, or presentation. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'

export const DOC_SET_COMMAND = `${PLATFORM_SLUG} doc set <slug> --scope S [--subject X] [--cwd PATH] --title T --reason TEXT [--expect REVISION] (--file F | body on stdin)`

export function missingDocSetArguments(input: {
  slug?: string
  scope?: string
  title?: string
  reason?: string
  creating?: boolean
}): string[] {
  return [
    !input.slug ? 'slug' : null,
    !input.scope ? '--scope' : null,
    input.creating !== false && input.title === undefined ? '--title' : null,
    !input.reason?.trim() ? '--reason' : null,
  ].filter((value): value is string => value !== null)
}

export function effectiveDocSetTitle(requested: string | undefined, stored: string | undefined) {
  return requested ?? stored
}
