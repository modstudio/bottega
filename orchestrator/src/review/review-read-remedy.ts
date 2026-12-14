// concern: review-read
/** Builds the one command that records an architect's read of a change. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'

export function reviewReadRemedy(input: { sha?: string }): string {
  return `${PLATFORM_SLUG} review read --cwd <tree> --sha ${input.sha ?? '<tip>'} --note "<what was read and why it lands>"`
}
