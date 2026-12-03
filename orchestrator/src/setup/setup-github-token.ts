// concern: setup-github-token
/** Pure identity-specific setup guidance for GitHub credentials. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'

export function githubTokenSetRemedy(): string {
  return `${PLATFORM_SLUG} credential set github/token --account (or ${PLATFORM_SLUG} credential set github/token --space <slug> --shared); for an owner token use github/<owner>/token`
}
