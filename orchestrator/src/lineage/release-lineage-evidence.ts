// concern: release lineage evidence
/** Selects release evidence in authority order without treating an unavailable source as absence. */

export type ReleaseEvidenceReading =
  | { source: 'live' | 'hosted' | 'local'; commit: string }
  | { source: 'none'; errors: string[] }

export type ReleaseEvidenceSources = {
  live(): Promise<{ commit: string } | { error: string }>
  hosted(): Promise<{ commit: string | null } | { error: string }>
  local(): { commit: string | null } | { error: string }
}

/** Live observation is authoritative; hosted cross-machine proof is fallback; local history is a hint. */
export async function selectReleaseEvidence(
  sources: ReleaseEvidenceSources,
): Promise<ReleaseEvidenceReading> {
  const errors: string[] = []
  const live = await sources.live()
  if ('commit' in live) return { source: 'live', commit: live.commit }
  errors.push(`live: ${live.error}`)

  const hosted = await sources.hosted()
  if ('commit' in hosted && hosted.commit) return { source: 'hosted', commit: hosted.commit }
  if ('error' in hosted) errors.push(`hosted: ${hosted.error}`)

  const local = sources.local()
  if ('commit' in local && local.commit) return { source: 'local', commit: local.commit }
  if ('error' in local) errors.push(`local: ${local.error}`)
  return { source: 'none', errors }
}
