// concern: refusal-override rules
/** Reads the stored permission lists an Override rule can sit in: the signed-in user's settings row merged with this machine's overlay. Knows where those lists live; must not know which code is asked or who may pass it. */
import { readMachinePermissions } from '../../../shared/machine-config.ts'
import type { SettingsPermissionList } from '../../../shared/settings-permission-lists.ts'
import {
  type OwnedSettings,
  parseStoredOwnedSettings,
  permissionLists,
} from '../settings/settings.ts'
import { mergeMachinePermissionOverlay } from '../settings/settings-permission-overlay.ts'
import { readSignedInUserSettingsRow } from '../settings/settings-user-row.ts'

/** The most one pass decision waits for the stored settings row. */
export const STORED_RULES_DEADLINE_MS = 3000

export type StoredPermissionLists = Record<SettingsPermissionList, string[]>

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
 * machine overlay. A row that cannot be read within the deadline leaves the overlay alone, so the
 * shipped defaults still decide and the override is never held up by an unreachable record.
 */
export async function readStoredPermissionLists(
  readRow: typeof readSignedInUserSettingsRow = readSignedInUserSettingsRow,
  deadlineMs = STORED_RULES_DEADLINE_MS,
): Promise<StoredPermissionLists> {
  const overlay = readMachinePermissions()
  let hosted: OwnedSettings = { permissions: {}, hooks: {}, envKeys: [] }
  try {
    const { row } = await withinDeadline(readRow(), deadlineMs)
    if (row) hosted = parseStoredOwnedSettings(row.body)
  } catch {
    // The settings row is unreachable or unreadable; the machine overlay and the defaults decide.
  }
  return permissionLists(mergeMachinePermissionOverlay(hosted, overlay).settings.permissions)
}
