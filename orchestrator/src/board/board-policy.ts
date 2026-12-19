import type { BoardPurpose } from '../../../shared/board-purpose.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { HarnessName } from '../../../shared/harness-name.ts'
import { classifyCaller } from '../caller-classification.ts'
import { boardTextsSecretRefusal } from './board-text-secret.ts'

export const BOARD_POST_RATE_LIMIT = 10
export const BOARD_POST_RATE_WINDOW_MS = 10 * 60 * 1000
export const RATE_LIMITED =
  'board post rate limit reached; retry after the ten-minute author window'
export const BOARD_DUPLICATE_WINDOW_MS = 10 * 60 * 1000
export const BOARD_TITLE_MAX_CHARS = 120
export const BOARD_BODY_MAX_CHARS = 4000
export const HEADER_BREAK = /[\r\n\u2028\u2029]/g

/** Stored values are untrusted too: no interpolated value may create a new header line. */
export const boardHeaderValue = (value: string | number): string =>
  String(value).replace(HEADER_BREAK, ' ')

const BOARD_RETENTION_MS = 14 * 24 * 60 * 60 * 1000
const RUN_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The local operator has no session id; this reserved reader keeps receipts non-null. */
export const OPERATOR_READER = 'operator'

export type ArchitectIdentity = { session: string; harness: HarnessName }
export function architectIdentity(
  env: Record<string, string | undefined>,
): ArchitectIdentity | null {
  const caller = classifyCaller(env)
  if (caller.kind !== 'harness' || caller.session === OPERATOR_READER) return null
  return { session: caller.session, harness: caller.harness }
}

export type PresenceFact = {
  reader: string
  readerRunRecordId?: string | null
  role: 'operator' | 'architect' | 'worker'
  project: string
  machine: string
  lastSeen?: number
  live?: boolean
  runIds?: ReadonlySet<number | string>
  taskKeys?: ReadonlySet<string>
  taskAudienceOnly?: boolean
}
export type Audience =
  | { kind: 'operator' }
  | { kind: 'architects'; value?: string; all?: true; machine?: string }
  | { kind: 'spaces' }
  | { kind: 'project'; value: string }
  | { kind: 'workers'; value: string }
  | { kind: 'task'; value: string }
  | { kind: 'run'; value: number | string }
  | { kind: 'machine'; value: string }
  | { kind: 'session'; value: string }

function qualifiedArchitectAudience(expression: string): Audience | null {
  const match = /^architects:([^@]+)@([^@]+)$/.exec(expression)
  if (!match?.[1]?.trim() || !match[2]?.trim()) return null
  if (match[1] === 'all') return { kind: 'architects', all: true, machine: match[2] }
  return { kind: 'architects', value: match[1], machine: match[2] }
}

function parseRunAudience(value: string, expression: string): Audience {
  const id = Number(value)
  if (Number.isSafeInteger(id) && id > 0) return { kind: 'run', value: id }
  if (RUN_UUID.test(value)) return { kind: 'run', value }
  throw new Error(`invalid run audience ${expression}; use run:<positive id>`)
}

export function parseAudience(expression: string): Audience {
  if (expression === 'operator') return { kind: 'operator' }
  if (expression === 'architects') return { kind: 'architects' }
  if (expression === 'architects:all') return { kind: 'architects', all: true }
  const qualifiedArchitects = qualifiedArchitectAudience(expression)
  if (qualifiedArchitects) return qualifiedArchitects
  if (expression.startsWith('architects:') && expression.slice('architects:'.length).trim())
    return { kind: 'architects', value: expression.slice('architects:'.length) }
  if (expression === 'spaces') return { kind: 'spaces' }
  const match = /^(project|workers|task|run|machine|session):(.+)$/.exec(expression)
  if (!match?.[2]?.trim())
    throw new Error(
      `unsupported board audience ${expression}; use operator, architects, architects:all, architects:<project>, spaces, project:<name>, task:<KEY>, workers:<project>, run:<id>, machine:<name>, or session:<id>`,
    )
  if (match[1] === 'session' && (match[2] === OPERATOR_READER || match[2].startsWith('run:')))
    throw new Error(`session:${match[2]} is reserved; use audience ${match[2]}`)
  if (match[1] === 'run') return parseRunAudience(match[2], expression)
  return {
    kind: match[1] as 'project' | 'workers' | 'task' | 'machine' | 'session',
    value: match[2],
  }
}

export function boardAudienceLocality(audience: string) {
  return parseAudience(audience).kind === 'machine'
    ? ('machine-audience' as const)
    : ('shared' as const)
}

export function localBoardAudienceRefusal(audience: Audience): string | null {
  if (audience.kind !== 'spaces') return null
  return 'spaces audience requires the hosted board; adopt this installation, then retry with --audience spaces'
}

/** The controlled topic that marks a notice about the platform every project depends on. */
const PLATFORM_NOTICE_TOPIC = 'platform'

/** A platform-project architect's request or standing notice to every architect, tagged platform. */
function platformNoticeToAllArchitects(input: {
  purpose?: BoardPurpose
  audience: Audience
  authorProject: string | null
  topics?: readonly string[]
}): boolean {
  return (
    input.authorProject === PLATFORM_SLUG &&
    input.audience.kind === 'architects' &&
    Boolean(input.audience.all) &&
    Boolean(input.topics?.includes(PLATFORM_NOTICE_TOPIC)) &&
    (input.purpose === 'request' || input.purpose === 'standing')
  )
}

export function acknowledgementRefusal(input: {
  ackRequired: boolean
  purpose?: BoardPurpose
  audience: Audience
  authorKind: 'operator' | 'architect'
  authorProject: string | null
  topics?: readonly string[]
}): string | null {
  if (input.ackRequired && input.purpose === 'information')
    return 'an information message cannot require acknowledgement; use purpose request or standing, or post without acknowledgement'
  if (!input.ackRequired || input.authorKind === 'operator') return null
  if (input.audience.kind === 'project' && input.audience.value === input.authorProject) return null
  if (platformNoticeToAllArchitects(input)) return null
  return 'an architect may require acknowledgement only for project:<your project>; address project:<your project>, post as the operator, or post as the platform project to architects:all with topic platform and purpose request or standing'
}

export function standingPostingRefusal(input: {
  purpose: BoardPurpose
  audience: Audience
  authorKind: 'operator' | 'architect'
  authorProject: string | null
  ackRequired?: boolean
  topics?: readonly string[]
}): string | null {
  if (input.purpose !== 'standing' || input.authorKind === 'operator') return null
  const ownProject = input.authorProject
  if (input.ackRequired && platformNoticeToAllArchitects(input)) return null
  if (input.audience.kind === 'architects' && !input.audience.all && !input.audience.value)
    return null
  if (
    (input.audience.kind === 'project' || input.audience.kind === 'workers') &&
    input.audience.value === ownProject
  )
    return null
  return 'an architect may post a standing message only to its own project; use architects, project:<your project>, or workers:<your project>, or post as request or information'
}

export function architectsPostingRefusal(
  audience: Audience,
  postingProject: string | null | undefined,
): string | null {
  if (audience.kind === 'architects' && !audience.all && !audience.value && !postingProject)
    return 'plain architects requires a posting project; use architects:all or architects:<project>'
  return null
}

export function architectMachineRefusal(
  audience: Audience,
  registeredMachineNames: readonly string[],
): string | null {
  if (audience.kind !== 'architects' || !audience.machine) return null
  const names = [...new Set(registeredMachineNames)].sort()
  if (names.includes(audience.machine)) return null
  const registered = names.length > 0 ? names.join(', ') : 'none'
  return `unknown board machine ${audience.machine}; registered machines: ${registered}; use architects:<project>@<registered-machine>`
}

export function runAudienceRefusal(
  audience: Audience,
  author: 'operator' | 'architect',
  authorSession: string | null,
  ownerSession: string | null,
): string | null {
  if (audience.kind !== 'run' || author === 'operator' || authorSession === ownerSession)
    return null
  const owner = ownerSession ? `is owned by session ${ownerSession}` : 'has no owning session'
  return `run ${audience.value} ${owner}; address project:<name> or workers:<project>, or ask the owner`
}

export function resolveAudience(
  audience: Audience,
  presence: PresenceFact[],
  now: number,
  liveWindowMs: number,
  postingProject: string | null = null,
): string[] {
  if (audience.kind === 'operator') return [OPERATOR_READER]
  const live = presence.filter(
    (row) =>
      (audience.kind === 'task' || !row.taskAudienceOnly) &&
      (row.live !== undefined
        ? row.live
        : row.lastSeen !== undefined && now - row.lastSeen <= liveWindowMs && row.lastSeen <= now),
  )
  const readers = (facts: PresenceFact[]) => [...new Set(facts.map((row) => row.reader))]
  if (audience.kind === 'spaces') return readers(live)
  if (audience.kind === 'architects') {
    const project = audience.all ? null : (audience.value ?? postingProject)
    return readers(
      live.filter(
        (row) =>
          row.role === 'architect' &&
          (project === null || row.project === project) &&
          (!audience.machine || row.machine === audience.machine),
      ),
    )
  }
  if (audience.kind === 'project')
    return readers(live.filter((row) => row.project === audience.value))
  if (audience.kind === 'workers')
    return readers(live.filter((row) => row.role === 'worker' && row.project === audience.value))
  if (audience.kind === 'task')
    return readers(live.filter((row) => row.taskKeys?.has(audience.value)))
  if (audience.kind === 'run')
    return readers(live.filter((row) => row.role === 'worker' && row.runIds?.has(audience.value)))
  if (audience.kind === 'machine')
    return readers(live.filter((row) => row.machine === audience.value))
  return readers(live.filter((row) => row.role === 'architect' && row.reader === audience.value))
}

export function audienceDescription(audience: string | null, sharedSpaceReach = false): string {
  if (sharedSpaceReach || audience === 'spaces') return 'everyone sharing a space with the author'
  if (audience === null) return "the thread root's audience"
  return audience
}

export function requireRealSession(session: string, action: string): void {
  if (!session.trim() || session === OPERATOR_READER || session.startsWith('run:'))
    throw new Error(
      `${action} requires a real session id for an architect; use run:<id> only as a worker reader`,
    )
}

export const messageIsLive = (
  message: { expiresAt: number; withdrawnAt: number | null },
  now: number,
) => message.withdrawnAt === null && message.expiresAt > now

export const messageCanBeReaped = (
  message: { expiresAt: number; withdrawnAt: number | null },
  now: number,
) => now >= (message.withdrawnAt ?? message.expiresAt) + BOARD_RETENTION_MS

export function postDecision(input: {
  recentPosts: number
  duplicate: boolean
}): 'post' | 'drop-duplicate' | 'rate-limited' {
  if (input.duplicate) return 'drop-duplicate'
  return input.recentPosts >= BOARD_POST_RATE_LIMIT ? 'rate-limited' : 'post'
}

export function validatePostNoticeInput(input: {
  title: string
  body: string
  task?: string
  paths?: string[]
  topics?: string[]
  ackRequired?: boolean
  deadlineMs?: number
}): void {
  const lineBreak = /[\r\n\u2028\u2029]/
  const headerFields: Array<[string, string | undefined]> = [
    ['title', input.title],
    ['task tag', input.task],
    ...(input.paths ?? []).map((value) => ['path tag', value] as [string, string]),
    ...(input.topics ?? []).map((value) => ['topic', value] as [string, string]),
  ]
  for (const [field, value] of headerFields)
    if (value !== undefined && lineBreak.test(value))
      throw new Error(`board notice ${field} contains a line break; remove it and retry`)
  if (input.title.length > BOARD_TITLE_MAX_CHARS)
    throw new Error(`board notice title exceeds ${BOARD_TITLE_MAX_CHARS} characters; shorten it`)
  if (input.body.length > BOARD_BODY_MAX_CHARS)
    throw new Error(`board notice body exceeds ${BOARD_BODY_MAX_CHARS} characters; shorten it`)
  const textRefusal = boardTextsSecretRefusal('board notice', [input.title, input.body])
  if (textRefusal) throw new Error(textRefusal)
  const tagRefusal = boardTextsSecretRefusal('board notice tag', [
    input.task,
    ...(input.paths ?? []),
    ...(input.topics ?? []),
  ])
  if (tagRefusal) throw new Error(tagRefusal)
  if (!input.title.trim() || !input.body.trim())
    throw new Error('board notice title and body are required')
  if (input.deadlineMs !== undefined && !input.ackRequired)
    throw new Error('a board notice deadline requires acknowledgement to be required')
}

export const needsAckEscalation = (input: {
  ackRequired: boolean
  deadline: number | null
  expiresAt: number
  withdrawnAt: number | null
  acknowledgedAt: number | null
  audienceAtPosting: boolean
  now: number
}) =>
  input.ackRequired &&
  input.deadline !== null &&
  input.deadline <= input.now &&
  messageIsLive(input, input.now) &&
  input.acknowledgedAt === null &&
  input.audienceAtPosting
