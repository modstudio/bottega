// concern: expiry policy for folders no longer registered as git worktrees

export const UNREGISTERED_TREE_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000

// A provisioner gets a full hour to finish creating and registering an ordinary folder before
// cleanup may consider it abandoned. Directory creation and Git setup normally complete together.
const PLAIN_STRAY_TREE_EXPIRY_MS = 60 * 60 * 1000

export type UnregisteredTreeExpiry = { expired: boolean; expiresAt: string }

/** Until when a folder git no longer registers is held. */
export function unregisteredTreeExpiry(
  lastActivityMs: number,
  nowMs: number,
): UnregisteredTreeExpiry {
  return expiryAfter(lastActivityMs, nowMs, UNREGISTERED_TREE_EXPIRY_MS)
}

function expiryAfter(lastActivityMs: number, nowMs: number, windowMs: number) {
  const expiresMs = lastActivityMs + windowMs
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
  return expiryAfter(input.lastActivityMs, input.nowMs, windowMs)
}
