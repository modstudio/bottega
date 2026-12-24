// concern: board-text-secret
/** Strict secret-shaped refusal for operator-authored board text. */

import { secretShapedRefusal } from '../../../shared/secret-shaped.ts'

export function boardTextSecretRefusal(leadingWords: string, text: string): string | null {
  return secretShapedRefusal(leadingWords, text)
}

export function boardTextsSecretRefusal(
  leadingWords: string,
  texts: Array<string | undefined>,
): string | null {
  for (const text of texts) {
    if (text === undefined) continue
    const refusal = boardTextSecretRefusal(leadingWords, text)
    if (refusal) return refusal
  }
  return null
}
