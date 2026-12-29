// concern: change-tree ownership
/** Resolves the session identity that holds a change tree's claims. */

import { sessionId } from '../database/db.ts'

export function requireChangeTreeSession(kind: 'worktree' | 'landing tree'): string {
  const ownerSession = sessionId()
  if (!ownerSession)
    throw new Error(
      `change-owned ${kind} creation requires an active session identity. To create the tree, run the command from an agent session.`,
    )
  return ownerSession
}
