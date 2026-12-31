import { readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const WRITE = /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+["`]?lifecycle_[a-z_]+\b/gi
const LIFECYCLE_CALLER =
  /^orchestrator\/src\/(?:lifecycle\/.*|commands\/change|workflow\/workflow-(?:change-close|cursor-worktrees))\.ts$/
const HOSTED_CLIENT = /\brecordApiClient\b/g
const root = fileURLToPath(new URL('..', import.meta.url))

function allowed(path: string): boolean {
  return (
    /^orchestrator\/src\/record\/record-lifecycle[^/]*\.ts$/.test(path) ||
    path.includes('/migrations/') ||
    /(?:\.test\.ts|\/test\/)/.test(path)
  )
}

export async function lifecycleWriteBoundaryFindings(directory = root): Promise<string[]> {
  const findings: string[] = []
  for await (const absolute of new Bun.Glob('**/*.{ts,sql}').scan({
    cwd: directory,
    absolute: true,
    dot: true,
    onlyFiles: true,
  })) {
    const path = relative(directory, absolute)
    if (allowed(path) || path.includes('/node_modules/') || path.startsWith('.git/')) continue
    const source = readFileSync(absolute, 'utf8')
    if (LIFECYCLE_CALLER.test(path)) {
      const calls = source
        // Tree creation uses the caller's identity for admission.
        .replace(/^.*import.*\brecordApiClient\b.*\n/gm, (line) =>
          path.endsWith('/tree-creation-admission.ts') ? '\n' : line,
        )
        .replace(
          path.endsWith('/tree-creation-admission.ts')
            ? /\brecordApiClient\(\)\.whoami\(\)/g
            : /$^/g,
          '',
        )
      for (const match of calls.matchAll(HOSTED_CLIENT)) {
        const line = calls.slice(0, match.index).split('\n').length
        findings.push(`${path}:${line}: lifecycle callers must use selectLifecycleClient`)
      }
    }
    for (const match of source.matchAll(WRITE)) {
      const line = source.slice(0, match.index).split('\n').length
      findings.push(
        `${path}:${line}: lifecycle table writes belong in orchestrator/src/record/record-lifecycle*.ts`,
      )
    }
  }
  return findings.sort()
}

if (resolve(Bun.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const findings = await lifecycleWriteBoundaryFindings()
  if (findings.length > 0) {
    console.error(findings.join('\n'))
    process.exit(1)
  }
  console.log('lifecycle write boundary: passed')
}
