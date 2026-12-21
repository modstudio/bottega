import { PLATFORM_SLUG } from './brand.ts'
import { RECORD_SPACE_HEADER_NAME } from './record-request-headers.ts'
import { type RefusalRemedy, refusal, renderRefusal, renderRemedyLine } from './refusal.ts'

export function recordSignInRemedy(email: string): Extract<RefusalRemedy, { kind: 'command' }> {
  return {
    kind: 'command',
    argv: [PLATFORM_SLUG, 'record', 'sign-in', '--email', email],
  }
}

export const RECORD_SIGN_IN_REMEDY = `record session is missing or expired; run \`${recordSignInRemedy('<email>').argv.join(' ')}\``
export const RECORD_API_REACHABILITY_REMEDY =
  'check machine config record.api_url and make the hosted record API reachable, then retry'
export const HOSTED_HUB_CONFIGURATION_REMEDY = `run \`${PLATFORM_SLUG} config set hub.url <address>\``
export const HOSTED_HUB_REACHABILITY_REMEDY =
  'check machine config hub.url and make the hosted hub reachable, then retry'
export const RECORD_DOCTOR_REMEDY = renderRemedyLine({
  kind: 'command',
  argv: [PLATFORM_SLUG, 'record', 'doctor'],
})
export const RECORD_ACTIVE_SPACE_REMEDY = `record session has no active space; run \`${PLATFORM_SLUG} record space switch <slug>\``
export const RECORD_PERSONAL_SPACE_REMEDY = `run \`${PLATFORM_SLUG} record sign-in\` to restore the personal space`
export const RECORD_WRITE_SPACE_REMEDY = `send the destination space in the ${RECORD_SPACE_HEADER_NAME} header, then retry`
const RECORD_CROSS_SPACE_DESTINATION_REMEDY = 'send the cross-space read without a destination'
export type WriteSpaceRefusal = { refused: 'write-destination' }
export type CrossSpaceDestinationRefusal = { refused: 'cross-space-destination' }
export function recordWriteSpaceRefusal() {
  return {
    status: 409 as const,
    body: {
      error: 'write request names no destination space',
      remedy: RECORD_WRITE_SPACE_REMEDY,
    },
  }
}
export function recordCrossSpaceDestinationRefusal() {
  return {
    status: 400 as const,
    body: {
      error: 'cross-space read includes a destination',
      remedy: RECORD_CROSS_SPACE_DESTINATION_REMEDY,
    },
  }
}
export const RUN_RETRY_REMEDY = `${PLATFORM_SLUG} run retry <run>`

export type HostedRequestSafety = 'probe' | 'idempotent' | 'non-idempotent'

export function hostedRequestSafety(method?: string): HostedRequestSafety {
  const normalized = method?.toUpperCase() ?? 'GET'
  return normalized === 'GET' || normalized === 'HEAD' ? 'probe' : 'non-idempotent'
}

export function hostedRequestSafetyStatement(outcome: HostedRequestSafety): string {
  if (outcome === 'probe') return 'nothing was written'
  if (outcome === 'idempotent') return 'safe to retry'
  return 'the write may have been applied; check before retrying'
}

export function recordUnreachableRefusal(
  origin: string,
  detail: string,
  outcome: HostedRequestSafety,
): string {
  return renderRefusal(
    refusal(
      'record.hosted-unreachable',
      `the hosted record at ${origin} could not be reached (${detail}); ${hostedRequestSafetyStatement(outcome)}`,
      {
        kind: 'command',
        argv: [PLATFORM_SLUG, 'record', 'doctor'],
      },
    ),
  )
}

export const configAccessRemedy = (space?: string) =>
  `signed-in user lacks config access${space ? ` in record space ${space}` : ''}; a space owner or admin grants it with \`${PLATFORM_SLUG} record space access grant <email>\``

export function declaredProjectSpaceRemedy(project: string): string {
  return `${PLATFORM_SLUG} project set ${project} --space <slug>`
}

export function undeclaredProjectSpaceRefusal(project: string): string {
  return `project ${project} has no declared record space; run \`${declaredProjectSpaceRemedy(project)}\``
}

export function recordSpaceMembershipRefusal(space: string): string {
  return (
    `the signed-in user is not a member of record space ${space}; ` +
    `list the spaces you belong to with \`${PLATFORM_SLUG} record space list\`; ` +
    `if the space is not there, an invitation from a member of that space is needed; list invitations with ` +
    `\`${PLATFORM_SLUG} record space invitations\`, then accept one with ` +
    `\`${PLATFORM_SLUG} record space accept <invitation-id>\``
  )
}

export function recordSpaceOwnerRequiredRemedy(
  verb: string,
  alternatives: readonly ('project' | 'account')[] = [],
): string {
  const flags = [
    '--space <slug>',
    ...alternatives.map((alternative) =>
      alternative === 'project' ? '--project <name>' : '--account',
    ),
  ]
  return `${verb} writes to a record space and names none; pass ${flags.join(', or ')}`
}

export const pinnedSpaceMismatchRemedy = (pinned: string, pinFile: string) =>
  `record active space differs from this machine's initialized hosted-config space; switch back to ${pinned}, or delete ${pinFile} (the file that pins this machine's home space) and run \`${PLATFORM_SLUG} machine config machine init --space <slug>\` for the other space`

export const pinnedUserMismatchRemedy = (pinned: string, pinFile: string) =>
  `record signed-in user differs from this machine's initialized hosted-config user; sign back in as ${pinned}, or delete ${pinFile} (the file that pins this machine's home user) and run \`${PLATFORM_SLUG} machine config machine init --space <slug>\` for the other user`
