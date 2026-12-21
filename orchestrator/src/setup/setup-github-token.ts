// concern: setup-github-token
/** Pure identity-specific setup guidance for GitHub credentials. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { GITHUB_TOKEN_PATH } from '../config/github-token-path.ts'

export function githubTokenSetRemedy(): string {
  return `${PLATFORM_SLUG} config set ${GITHUB_TOKEN_PATH} --account --reach all (or ${PLATFORM_SLUG} config set ${GITHUB_TOKEN_PATH} --space <slug> --shared); for an owner token use github/<owner>/token`
}
