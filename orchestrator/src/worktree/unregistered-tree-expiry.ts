// concern: expiry policy for folders no longer registered as git worktrees

export const UNREGISTERED_TREE_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000

export type UnregisteredTreeExpiry = { expired: boolean; expiresAt: string }

/** Until when a folder git no longer registers is held. */
export function unregisteredTreeExpiry(
  lastActivityMs: number,
  nowMs: number,
): UnregisteredTreeExpiry {
  const expiresMs = lastActivityMs + UNREGISTERED_TREE_EXPIRY_MS
  return { expired: nowMs >= expiresMs, expiresAt: new Date(expiresMs).toISOString() }
}
