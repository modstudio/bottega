// concern: canon-mirror pull-request parsing
/** Parses the bounded gh listing used by canon mirror publication. */

import type { CanonMirrorPullRequest } from './canon-mirror-port.ts'

export function parseCanonMirrorPullRequest(text: string): CanonMirrorPullRequest | null {
  const row = (
    JSON.parse(text) as Array<{
      number: number
      url: string
      headRefOid: string
      headRefName: string
      baseRefName: string
      statusCheckRollup?: Array<{ status?: string; conclusion?: string }>
    }>
  )[0]
  if (!row) return null
  const checks = row.statusCheckRollup ?? []
  const state = checks.some((check) => check.conclusion && check.conclusion !== 'SUCCESS')
    ? 'failed'
    : checks.some((check) => !check.conclusion || check.status !== 'COMPLETED')
      ? 'pending'
      : 'passed'
  return {
    number: row.number,
    url: row.url,
    headSha: row.headRefOid,
    headRef: row.headRefName,
    baseRef: row.baseRefName,
    checks: state,
  }
}
