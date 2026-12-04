// concern: setup-github-token
/** Pure identity-specific setup guidance for GitHub credentials. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { GITHUB_TOKEN_PATH } from '../config/github-token.ts'

export function githubTokenSetRemedy(): string {
  return `${PLATFORM_SLUG} credential set ${GITHUB_TOKEN_PATH} --account (or ${PLATFORM_SLUG} credential set ${GITHUB_TOKEN_PATH} --space <slug> --shared); for an owner token use github/<owner>/token`
}
