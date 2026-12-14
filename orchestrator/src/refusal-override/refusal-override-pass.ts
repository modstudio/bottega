// concern: refusal-override pass
/** Holds the one override a command invocation asked for and hands it to the refusal site that earns it. Knows the ambient request and its single use; must not know which verb refuses. */
import type { Database } from 'bun:sqlite'
import { refusal, renderRefusal } from '../../../shared/refusal.ts'
import type { SettingsPermissionList } from '../../../shared/settings-permission-lists.ts'
import {
  db,
  isStoreFencedAfterCheckoutMove,
  sessionId,
  storeWritesRefused,
  writableDb,
} from '../database/db.ts'
import { type LandingOverrideFacts, recordRefusalOverride } from './refusal-override.ts'
import type { FeedbackNotePort } from './refusal-override-feedback.ts'
import { refusalOverrideFeedbackApplies } from './refusal-override-feedback-decision.ts'
import {
  decideRefusalPass,
  type PassableRefusalCode,
  resolveOverrideActors,
  type StoredRules,
} from './refusal-override-policy.ts'
import {
  buildOverrideRequest,
  type OverrideFlags,
  type OverrideRequest,
} from './refusal-override-request.ts'
import { findUnspentRefusalOverride, spendRefusalOverride } from './refusal-override-spend.ts'
import type { OverrideType } from './refusal-override-vocabulary.ts'

/** The one thing a pass is spent on: a task, run, commit, branch or document. */
export type RefusalSubject = { kind: string; id: string }

/** What the stored Override rules decided for the code a request names, resolved once at the install. */
export type OverrideResolution = {
  /** Who the stored Override rule lets pass the code: the default rule set decides when no stored rule names it. */
  actors: SettingsPermissionList
  /** False when the stored settings row could not be read, so an agent override fails closed. */
  rulesReadable: boolean
}

let ambient:
  | ({
      request: OverrideRequest
      spent: boolean
      notes: FeedbackNotePort | undefined
    } & OverrideResolution)
  | null = null

/**
 * Installs the validated request for this invocation with the rule resolution that decides it;
 * the root command calls it once. `null` clears the pass. `notes` replaces the note store the
 * feedback of a judged-wrong bypass files into, for a test.
 */
export function installOverrideRequest(request: null): void
export function installOverrideRequest(
  request: OverrideRequest,
  resolution: OverrideResolution,
  notes?: FeedbackNotePort,
): void
export function installOverrideRequest(
  request: OverrideRequest | null,
  resolution?: OverrideResolution,
  notes?: FeedbackNotePort,
): void {
  ambient = request && resolution ? { request, ...resolution, spent: false, notes } : null
}

/** Installs this invocation's request, or clears the pass when no override flag is present. */
export async function applyOverrideFlags(
  flags: OverrideFlags,
  openDatabase: () => Database,
  readStoredLists: () => Promise<StoredRules>,
): Promise<void> {
  const asked =
    flags.override !== undefined ||
    flags.reason !== undefined ||
    flags.ruling !== undefined ||
    flags.disposition !== undefined
  const request = asked ? await buildOverrideRequest(openDatabase(), flags) : null
  // One bounded read of the stored rules per invocation: the request names exactly one code.
  if (!request) {
    installOverrideRequest(null)
    return
  }
  const stored = await readStoredLists().catch(
    (): StoredRules => ({ lists: { allow: [], ask: [], deny: [] }, readable: false }),
  )
  installOverrideRequest(request, {
    actors: resolveOverrideActors(request.code, stored.lists),
    rulesReadable: stored.readable,
  })
}

/**
 * Reads the type of the override this invocation carries for `code`, or null when no request names
 * that code. Read-only: it never spends the pass, so a site can decide before it passes.
 */
export function overrideRequestType(code: PassableRefusalCode): OverrideType | null {
  return ambient && ambient.request.code === code ? ambient.request.type : null
}

/**
 * Reads the reason and ruling of the override this invocation carries for `code`, or null when no
 * request names that code. Read-only, so a warning can name what a pass rested on.
 */
export function overrideRequestFacts(
  code: PassableRefusalCode,
): { type: OverrideType; reason: string; rulingId: string | null } | null {
  if (!ambient || ambient.request.code !== code) return null
  const { type, reason, rulingId } = ambient.request
  return { type, reason, rulingId }
}

/**
 * Asks whether `code` on `subject` may pass. The override this invocation carries wins when it
 * names the code; a caller with no command line (an MCP tool) otherwise spends one unspent
 * recorded pass for the code and subject, by whichever session granted it. False when neither
 * exists, so the site keeps its refusal. A pass that policy or an earlier use forbids throws a
 * refusal that says why. A passed refusal is recorded once; a spent recorded pass records nothing.
 * @public Each refusal site adopts it as its own change lands.
 */
export function passRefusal(
  code: PassableRefusalCode,
  subject: RefusalSubject,
  database?: Database,
  landing?: LandingOverrideFacts,
): boolean {
  if (!ambient || ambient.request.code !== code) return spendRecordedPass(code, subject, database)
  return recordPass(code, subject, true, database, landing)
}

/** Spends the oldest unspent recorded pass for the code and subject once; false when none exists or the caller is worker-classified. */
function spendRecordedPass(
  code: PassableRefusalCode,
  subject: RefusalSubject,
  database: Database | undefined,
): boolean {
  // A worker-classified caller never lands or edits through a pass another session recorded.
  if (storeWritesRefused()) return false
  // A fenced store is mid-move and cannot be read; the refusal stands rather than fail on the read.
  if (!database && isStoreFencedAfterCheckoutMove()) return false
  const lookup = lookupOf(code, subject)
  if (findUnspentRefusalOverride(database ?? db(), lookup) === null) return false
  return spendRefusalOverride(database ?? writableDb(), lookup) !== null
}

function lookupOf(code: PassableRefusalCode, subject: RefusalSubject) {
  return { code, subjectKind: subject.kind, subjectId: subject.id }
}

/**
 * Records the pass the override of this invocation asks for on `subject`; false when no request
 * names `code`. The grant verb uses it alone, so it never spends a pass an earlier grant left.
 */
export function recordRequestedPass(
  code: PassableRefusalCode,
  subject: RefusalSubject,
  database?: Database,
  landing?: LandingOverrideFacts,
): boolean {
  return recordPass(code, subject, false, database, landing)
}

/** Records the requested pass; `used` writes the row already spent, for a pass the site uses at once, and a grant leaves it unspent for a later caller. */
function recordPass(
  code: PassableRefusalCode,
  subject: RefusalSubject,
  used: boolean,
  database?: Database,
  landing?: LandingOverrideFacts,
): boolean {
  if (!ambient || ambient.request.code !== code) return false
  const { request } = ambient
  if (ambient.spent)
    throw new Error(
      renderRefusal(
        refusal(
          'refusal-override.pass-spent',
          `refusing a second pass of ${code} on ${subject.kind} ${subject.id}: the override of this command already passed one refusal`,
          {
            kind: 'edit',
            text: 'rerun with a new --override for the next refusal; each pass is for one subject',
          },
        ),
      ),
    )
  const decision = decideRefusalPass({
    code,
    type: request.type,
    actors: ambient.actors,
    rulesReadable: ambient.rulesReadable,
  })
  if (!decision.pass) throw new Error(renderRefusal(decision.refusal))
  const store = database ?? writableDb()
  const session = sessionId(store)
  recordRefusalOverride(store, {
    code,
    type: request.type,
    who: session,
    sessionId: session,
    subjectKind: subject.kind,
    subjectId: subject.id,
    reason: request.reason,
    disposition: request.disposition ?? 'accepted',
    rulingId: request.rulingId,
    landing,
    spent: used,
  })
  ambient.spent = true
  fileFeedback(request, subject, session, ambient.notes)
  return true
}

/**
 * A bypass judged wrong or disproportionate owes its code a note. The pass is already recorded and
 * the caller is synchronous, so the note is filed behind it and can neither fail nor undo the pass.
 */
function fileFeedback(
  request: OverrideRequest,
  subject: RefusalSubject,
  session: string | null,
  notes: FeedbackNotePort | undefined,
): void {
  const disposition = request.disposition ?? 'accepted'
  if (!refusalOverrideFeedbackApplies(request.type, disposition)) return
  const facts = {
    code: request.code,
    type: request.type,
    disposition,
    reason: request.reason,
    subject,
    session,
  }
  void import('./refusal-override-feedback.ts').then(
    ({ fileRefusalOverrideFeedback }) => fileRefusalOverrideFeedback(facts, process.cwd(), notes),
    () => undefined,
  )
}
