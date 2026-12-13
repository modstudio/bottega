// concern: release migration set policy
/** Decides whether the installed migrator has proved it can read a candidate migration set. */

export type ReleaseMigrationSetDecision = { action: 'apply' } | { action: 'refuse' }

export function releaseMigrationSetDecision(input: {
  installedHash: string
  candidateHash: string
}): ReleaseMigrationSetDecision {
  return input.installedHash === input.candidateHash ? { action: 'apply' } : { action: 'refuse' }
}
