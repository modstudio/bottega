import markerPatterns from './attribution-markers.json'

const ATTRIBUTION_MARKER_PATTERNS: readonly string[] = markerPatterns

const attributionMarker = new RegExp(ATTRIBUTION_MARKER_PATTERNS.join('|'), 'iu')

export type AttributionFinding = {
  line: number
  text: string
}

/** Return only lines that make an attribution claim; ordinary AI discussion is allowed. */
export function attributionFindings(text: string): AttributionFinding[] {
  return text
    .split(/\r?\n/)
    .flatMap((line, index) =>
      attributionMarker.test(line) ? [{ line: index + 1, text: line }] : [],
    )
}

export type CommitIdentity = { name: string; email: string }

// A whole name only, so a person called Claude Shannon still commits.
const AI_NAME =
  /^(?:claude(?: code)?|chatgpt|codex|(?:github )?copilot|gemini|grok|cursor(?: agent)?|openai|anthropic)$/iu

/** Whether an author or committer is an AI or a test identity. The address is judged by the co-author rules. */
export function forbiddenIdentity({ name, email }: CommitIdentity): boolean {
  return AI_NAME.test(name.trim()) || attributionMarker.test(`Co-authored-by: x <${email}>`)
}

export const IDENTITY_REMEDY =
  'set your own user.name and user.email with git config, removing any repository, global or GIT_AUTHOR_ and GIT_COMMITTER_ environment value that names another'

export function identityFindingText(role: string, { name, email }: CommitIdentity): string {
  return `${role} ${name} <${email}> is an AI or test identity; run: ${IDENTITY_REMEDY}`
}

/** The `git log` arguments whose output `commitFindings` reads. */
export const COMMIT_LOG_ARGS = ['-z', '--format=%H%x00%an%x00%ae%x00%cn%x00%ce%x00%B'] as const

type CommitFields = [string, string, string, string, string, string]

/** Findings for every commit's author, committer and message; line 0 is an identity. */
export function commitFindings(log: string): (AttributionFinding & { source: string })[] {
  const fields = log.split('\0')
  const findings: (AttributionFinding & { source: string })[] = []
  for (let index = 0; index + 5 < fields.length; index += 6) {
    const [source, authorName, authorEmail, committerName, committerEmail, message] = fields.slice(
      index,
      index + 6,
    ) as CommitFields
    const identities = [
      ['author', { name: authorName, email: authorEmail }],
      ['committer', { name: committerName, email: committerEmail }],
    ] as const
    for (const [role, identity] of identities) {
      if (forbiddenIdentity(identity))
        findings.push({ source, line: 0, text: identityFindingText(role, identity) })
    }
    for (const finding of attributionFindings(message)) findings.push({ source, ...finding })
  }
  return findings
}
