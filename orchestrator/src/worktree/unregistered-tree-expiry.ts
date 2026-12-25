// concern: expiry policy for folders no longer registered as git worktrees

export const UNREGISTERED_TREE_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000

// A provisioner gets a full hour to finish creating and registering an ordinary folder before
// cleanup may consider it abandoned. Directory creation and Git setup normally complete together.
const PLAIN_STRAY_TREE_EXPIRY_MS = 60 * 60 * 1000

/** Every retention ruling names either who owns the folder or the time at which it ends. */
export type WorktreeRetentionEnd =
  | { owner: string; expiresAt?: never }
  | { expiresAt: string; owner?: never }

export type UnregisteredTreeExpiry = { expired: boolean; expiresAt: string }

/** Until when a folder git no longer registers is held. */
export function unregisteredTreeExpiry(
  lastActivityMs: number,
  nowMs: number,
): UnregisteredTreeExpiry {
  const expiresMs = lastActivityMs + UNREGISTERED_TREE_EXPIRY_MS
  return { expired: nowMs >= expiresMs, expiresAt: new Date(expiresMs).toISOString() }
}

/** Choose the single retention window for a folder that git no longer registers. */
export function unregisteredTreeFolderExpiry(input: {
  hasGit: boolean
  hasMarker: boolean
  runLikeName: boolean
  lastActivityMs: number
  nowMs: number
}): UnregisteredTreeExpiry {
  const runLike = input.hasGit || input.hasMarker || input.runLikeName
  const windowMs = runLike ? UNREGISTERED_TREE_EXPIRY_MS : PLAIN_STRAY_TREE_EXPIRY_MS
  const expiresMs = input.lastActivityMs + windowMs
  return { expired: input.nowMs >= expiresMs, expiresAt: new Date(expiresMs).toISOString() }
}
