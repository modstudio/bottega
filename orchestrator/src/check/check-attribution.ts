import { readFileSync, realpathSync } from 'node:fs'
import {
  attributionFindings,
  forbiddenIdentity,
  identityFindingText,
} from '../../../shared/attribution-markers.ts'
import { gitAt } from '../../../shared/git.ts'

export type SourcedAttributionFinding = {
  source: string
  line: number
  text: string
}

export function sourcedAttributionFindings(
  source: string,
  text: string,
): SourcedAttributionFinding[] {
  return attributionFindings(text).map((finding) => ({ source, ...finding }))
}

export function formatAttributionFinding(finding: SourcedAttributionFinding): string {
  return `${finding.source}:${finding.line}: ${finding.text}`
}

function gitText(args: string[], cwd: string): string {
  // The caller's environment is kept: it carries the identity git will stamp.
  const result = gitAt(cwd, args, { budget: 'git-plumbing', env: { ...process.env } })
  if (result.code !== 0) {
    // git's own words go to the terminal; the thrown refusal states the condition and the fix.
    process.stderr.write(result.stderr)
    throw new Error(
      `git ${args.join(' ')} failed with exit ${result.code}; set user.name and user.email with git config`,
    )
  }
  return result.stdout.trim()
}

/** Refusals for the author and committer git will stamp on the next commit in `cwd`. */
export function stampedIdentityFindings(cwd: string): SourcedAttributionFinding[] {
  return (['author', 'committer'] as const).flatMap((role) => {
    const variable = `GIT_${role.toUpperCase()}_IDENT`
    const ident = gitText(['var', variable], cwd)
    const match = /^(.*?) ?<(.*)> \d+ [+-]\d{4}$/.exec(ident)
    if (!match) throw new Error(`git var ${variable} returned an unreadable identity: ${ident}`)
    const identity = { name: match[1]!, email: match[2]! }
    return forbiddenIdentity(identity)
      ? [{ source: 'identity', line: 0, text: identityFindingText(role, identity) }]
      : []
  })
}

// A scratch repository's throwaway identity is never pushed, so only the guarded one is judged.
function inGuardedRepository(cwd: string): boolean {
  const guarded = process.env.BOTTEGA_GUARDED_GIT_COMMON_DIR
  if (!guarded) return false
  const common = gitText(['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd)
  return realpathSync(common) === realpathSync(guarded)
}

export function checkAttributionMain(argv: string[], cwd = process.cwd()): number {
  const path = argv[0]
  if (!path) {
    console.error('commit-msg: message path is required')
    return 1
  }
  const findings = attributionFindings(readFileSync(path, 'utf8'))
  for (const finding of findings) {
    console.error(`commit-msg:${finding.line}: AI attribution is not allowed: ${finding.text}`)
  }
  const identities = inGuardedRepository(cwd) ? stampedIdentityFindings(cwd) : []
  for (const finding of identities) console.error(`commit-msg: ${finding.text}`)
  return findings.length || identities.length ? 1 : 0
}

if (import.meta.main) process.exitCode = checkAttributionMain(process.argv.slice(2))
