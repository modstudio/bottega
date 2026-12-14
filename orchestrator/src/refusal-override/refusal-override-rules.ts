// concern: refusal-override rules
/** Reads the stored permission lists an Override rule can sit in: the signed-in user's settings row merged with this machine's overlay. Knows where those lists live; must not know which code is asked or who may pass it. */
import { readMachinePermissions } from '../../../shared/machine-config.ts'
import {
  type OwnedSettings,
  parseStoredOwnedSettings,
  permissionLists,
} from '../settings/settings.ts'
import { mergeMachinePermissionOverlay } from '../settings/settings-permission-overlay.ts'
import { readSignedInUserSettingsRow } from '../settings/settings-user-row.ts'
import type { StoredRules } from './refusal-override-policy.ts'

/** The most one pass decision waits for the stored settings row. */
const STORED_RULES_DEADLINE_MS = 3000

async function withinDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms)
  })
  try {
    return await Promise.race([work, deadline])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The stored lists for one pass decision: one bounded read of the settings row merged with the
 * machine overlay. A row that cannot be read within the deadline leaves the overlay alone and is
 * reported unreadable, so the caller fails closed for an agent; an absent row is readable and the
 * defaults decide.
 */
export async function readStoredPermissionLists(
  readRow: typeof readSignedInUserSettingsRow = readSignedInUserSettingsRow,
  deadlineMs = STORED_RULES_DEADLINE_MS,
  readOverlay: typeof readMachinePermissions = readMachinePermissions,
): Promise<StoredRules> {
  const overlay = readOverlay()
  let hosted: OwnedSettings = { permissions: {}, hooks: {}, envKeys: [] }
  let readable = true
  try {
    const { row } = await withinDeadline(readRow(), deadlineMs)
    if (row) hosted = parseStoredOwnedSettings(row.body)
  } catch {
    // The settings row is unreachable or unreadable; only the machine overlay is known.
    readable = false
  }
  return {
    lists: permissionLists(mergeMachinePermissionOverlay(hosted, overlay).settings.permissions),
    readable,
  }
}
