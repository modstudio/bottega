// concern: credential-decision
/** Pure payer-resolution rules and the refusal shape for a credential that must be set. */

import { PLATFORM_SLUG } from './brand.ts'
import { replacementConfigPath } from './config-path-replacements.ts'
import { configResolutionOrder, parseConfigPath, type ResolutionScope } from './config-store.ts'
import {
  type CredentialEnvironment,
  type CredentialIdentity,
  type CredentialMode,
  type CredentialPayer,
  type CredentialPreferencePayload,
  credentialIdentityPath,
} from './credential.ts'

export type CredentialCandidate = CredentialIdentity & {
  spaceId: string
  payer: CredentialPayer
  account?: {
    ownerUserId: string
    reachSpaceIds: readonly string[] | null
  }
}

export type CredentialResolution<Candidate extends CredentialCandidate = CredentialCandidate> =
  | {
      kind: 'resolved'
      credential: Candidate
      reason: 'project-preference' | 'space-preference' | 'account' | 'default-order'
    }
  | { kind: 'refused'; refusal: string }

export function credentialMatchesPreferenceSlot(
  credential: CredentialCandidate,
  preference: CredentialPreferencePayload,
  projectId: string | null,
): boolean {
  return (
    credential.payer === preference.payer &&
    (preference.binding === 'account'
      ? credential.account !== undefined
      : credential.account === undefined &&
        (preference.binding === 'project'
          ? projectId !== null && credential.projectId === projectId
          : credential.projectId === null))
  )
}

export function credentialPayerFromScope(scope: 'user' | 'space'): CredentialPayer {
  return scope === 'user' ? 'personal' : 'shared'
}

function credentialOrderSlot(
  scope: ResolutionScope,
  projectId: string | null,
): readonly [CredentialPayer, string | null, boolean] {
  const slots: Record<ResolutionScope, readonly [CredentialPayer, string | null, boolean]> = {
    'personal-project': ['personal', projectId, false],
    'personal-space': ['personal', null, false],
    'personal-account': ['personal', null, true],
    'shared-project': ['shared', projectId, false],
    'shared-space': ['shared', null, false],
  }
  return slots[scope]
}

/** Where a credential set is aimed; a project binding wins over its space. */
type CredentialSetTarget = {
  provider: string
  name: string | null
  type: string
  mode: CredentialMode
  environment: CredentialEnvironment
  payer: CredentialPayer
  account?: boolean
  projectName?: string | null
  spaceName?: string
}

/** The one spelling of a remedy that stores an account value: reach all, and the type its path names. */
export function accountValueSetArgv(path: string): string[] {
  const type = parseConfigPath(path).at(-1)!
  return [PLATFORM_SLUG, 'config', 'set', path, '--account', '--reach', 'all', '--type', type]
}

export function accountValueSetCommand(path: string): string {
  return accountValueSetArgv(path).join(' ')
}

/** One refusal shape for every credential that must be set: names the binding and the exact set command. */
function credentialSetRemedy(target: CredentialSetTarget): string {
  const name = replacementConfigPath(
    credentialIdentityPath(target.provider, target.name, target.type),
  )
  const payerOption = target.payer === 'shared' ? ' --shared' : ''
  const modeOption = target.mode === 'default' ? '' : ` --mode ${target.mode}`
  const environmentOption = target.environment === 'local' ? '' : ` --env ${target.environment}`
  const options = `${payerOption}${modeOption}${environmentOption}`
  if (target.account) return `${accountValueSetCommand(name)}${options}`
  const bindOption = target.projectName
    ? ` --project ${target.projectName}`
    : ` --space ${target.spaceName}`
  return `${PLATFORM_SLUG} config set ${name}${bindOption}${options}`
}

/** One refusal shape for every credential that must be set: names the binding and the exact set command. */
function credentialSetRefusalText(
  target: CredentialSetTarget,
  condition: string,
  action: string,
): string {
  const name = replacementConfigPath(
    credentialIdentityPath(target.provider, target.name, target.type),
  )
  const binding = target.account
    ? 'account'
    : target.projectName
      ? `project ${target.projectName}`
      : `space ${target.spaceName}`
  return `credential ${name} (mode ${target.mode}, env ${target.environment}) is ${condition} for ${binding}; ${action} \`${credentialSetRemedy(target)}\``
}

type CredentialRequest = {
  userId?: string
  personalSpaceId?: string | null
  spaceId: string
  projectId: string | null
  provider: string
  name: string | null
  type: string
  mode: CredentialMode
  environment: CredentialEnvironment
}

/** Subscription OAuth tokens represent one person's seat and can never use a shared row. */
function credentialIdentityIsPersonalOnly(
  identity: Pick<CredentialIdentity, 'provider' | 'name' | 'type'>,
): boolean {
  return (
    identity.provider === 'anthropic' && identity.name === null && identity.type === 'oauth-token'
  )
}

function candidateMatchesRequest(row: CredentialCandidate, input: CredentialRequest): boolean {
  const accountMatches =
    row.account !== undefined &&
    row.payer === 'personal' &&
    row.projectId === null &&
    row.spaceId === input.personalSpaceId &&
    row.account.ownerUserId === input.userId &&
    (row.account.reachSpaceIds === null || row.account.reachSpaceIds.includes(input.spaceId))
  const destinationMatches = row.account === undefined && row.spaceId === input.spaceId
  const projectMatches =
    input.projectId === null
      ? row.projectId === null
      : row.projectId === input.projectId || row.projectId === null
  return (
    (accountMatches || destinationMatches) &&
    projectMatches &&
    row.provider === input.provider &&
    row.name === input.name &&
    row.type === input.type &&
    row.mode === input.mode &&
    row.environment === input.environment
  )
}

function preferredReason(
  credential: CredentialCandidate,
  projectId: string | null,
  preference: CredentialPreferencePayload,
): 'account' | 'project-preference' | 'space-preference' {
  if (credential.account !== undefined) return 'account'
  return projectId !== null && preference.projectId ? 'project-preference' : 'space-preference'
}

export function resolveCredential<Candidate extends CredentialCandidate>(
  input: CredentialRequest & {
    projectName?: string
    spaceName?: string
    provider: string
    name: string | null
    type: string
    mode: CredentialMode
    environment: CredentialEnvironment
    candidates: readonly Candidate[]
    preferences: readonly CredentialPreferencePayload[]
  },
): CredentialResolution<Candidate> {
  const candidates = input.candidates.filter(
    (row) =>
      candidateMatchesRequest(row, input) &&
      (!credentialIdentityIsPersonalOnly(input) || row.payer !== 'shared'),
  )
  const preferences = input.preferences.filter(
    (row) =>
      row.provider === input.provider &&
      row.name === input.name &&
      row.type === input.type &&
      row.mode === input.mode &&
      row.environment === input.environment,
  )
  const preference =
    (input.projectId === null
      ? undefined
      : preferences.find((row) => row.projectId === input.projectId)) ??
    preferences.find((row) => row.projectId === null)
  if (preference) {
    const preferred = candidates.find((row) =>
      credentialMatchesPreferenceSlot(row, preference, input.projectId),
    )
    if (preferred)
      return {
        kind: 'resolved',
        credential: preferred,
        reason: preferredReason(preferred, input.projectId, preference),
      }
  }
  const order = configResolutionOrder(input.projectId).map((scope) =>
    credentialOrderSlot(scope, input.projectId),
  )
  for (const [payer, projectId, account] of order) {
    const credential = candidates.find(
      (row) =>
        row.payer === payer &&
        row.projectId === projectId &&
        (row.account !== undefined) === account,
    )
    if (credential)
      return { kind: 'resolved', credential, reason: account ? 'account' : 'default-order' }
  }
  return {
    kind: 'refused',
    refusal: credentialSetRefusalText(
      { ...input, payer: 'personal' },
      'missing',
      'pipe its value to',
    ),
  }
}
