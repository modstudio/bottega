import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Glob, spawnSync } from 'bun'
import { appRoutes } from './check-record-route-contracts.ts'

export type RecordRouteRead =
  | { route: string; kind: 'point' }
  | { route: string; kind: 'list'; cap: string; cursor: string }
  | { route: string; kind: 'unbounded'; reason: string }

type GitShowResult = { exitCode: number; stdout: string; stderr: string }
type GitShow = (root: string, commit: string) => GitShowResult

function manifestEntryFailures(
  entry: RecordRouteRead,
  byRoute: ReadonlyMap<string, RecordRouteRead>,
  exportedConstants: ReadonlySet<string>,
  addedUnbounded: ReadonlySet<string>,
): string[] {
  const failures: string[] = []
  if (byRoute.has(entry.route)) failures.push(`duplicate manifest entry ${entry.route}`)
  if (entry.kind === 'unbounded' && !entry.reason.trim())
    failures.push(`unbounded route ${entry.route} needs a reason`)
  if (entry.kind === 'unbounded' && addedUnbounded.has(entry.route))
    failures.push(`new unbounded list route ${entry.route}`)
  if (entry.kind === 'list' && !exportedConstants.has(entry.cap))
    failures.push(`${entry.route} page cap ${entry.cap} is not exported`)
  return failures
}

export function recordRouteReadFailures(
  routes: readonly string[],
  entries: readonly RecordRouteRead[],
  exportedConstants: ReadonlySet<string>,
  addedUnbounded: ReadonlySet<string> = new Set(),
): string[] {
  const failures: string[] = []
  const byRoute = new Map<string, RecordRouteRead>()
  for (const entry of entries) {
    failures.push(...manifestEntryFailures(entry, byRoute, exportedConstants, addedUnbounded))
    byRoute.set(entry.route, entry)
  }
  for (const route of routes.filter((route) => route.startsWith('GET '))) {
    if (!byRoute.has(route)) failures.push(`unclassified GET route ${route}`)
  }
  return failures.sort()
}

function exportedConstants(root: string): Set<string> {
  const names = new Set<string>()
  for (const path of new Glob('{orchestrator,shared}/**/*.ts').scanSync({ cwd: root })) {
    const source = readFileSync(resolve(root, path), 'utf8')
    for (const match of source.matchAll(/export\s+const\s+([A-Z][A-Z0-9_]*)\b/g))
      names.add(match[1]!)
  }
  return names
}

const gitShow: GitShow = (root, commit) => {
  const result = spawnSync({
    cmd: ['git', 'show', `${commit}:scripts/quality/record-route-reads.json`],
    cwd: root,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }
}

export function baseRecordRouteReads(
  root: string,
  commit: string | null,
  show: GitShow = gitShow,
): RecordRouteRead[] | null {
  if (!commit) return null
  const result = show(root, commit)
  if (result.exitCode === 0) return JSON.parse(result.stdout) as RecordRouteRead[]
  if (
    result.stderr.includes('does not exist in') ||
    result.stderr.includes('exists on disk, but not in')
  )
    return null
  const detail = result.stderr.trim() || `git show exited ${result.exitCode}`
  throw new Error(
    `could not read the record route read baseline at ${commit}: ${detail}; verify that the base commit is available and rerun the check`,
  )
}

export function checkRecordRouteReads(
  root = resolve(import.meta.dir, '..'),
  baseCommit: string | null = null,
  show: GitShow = gitShow,
): string[] {
  const path = resolve(root, 'scripts/quality/record-route-reads.json')
  const entries = JSON.parse(readFileSync(path, 'utf8')) as RecordRouteRead[]
  const baseEntries = baseRecordRouteReads(root, baseCommit, show)
  const acceptedUnbounded = new Set(
    baseEntries?.filter((entry) => entry.kind === 'unbounded').map((entry) => entry.route) ?? [],
  )
  const addedUnbounded = new Set(
    baseEntries === null
      ? []
      : entries
          .filter((entry) => entry.kind === 'unbounded' && !acceptedUnbounded.has(entry.route))
          .map((entry) => entry.route),
  )
  return recordRouteReadFailures(appRoutes(), entries, exportedConstants(root), addedUnbounded)
}

if (import.meta.main) {
  const started = performance.now()
  const args = Bun.argv.slice(2)
  const base = args.find((argument) => argument.startsWith('--base='))?.slice(7) ?? null
  if (args.length > (base ? 1 : 0) || args.some((argument) => !argument.startsWith('--base='))) {
    console.error('usage: bun scripts/check-record-route-reads.ts [--base=<commit>]')
    process.exit(1)
  }
  try {
    const failures = checkRecordRouteReads(resolve(import.meta.dir, '..'), base)
    for (const failure of failures) console.error(`record route read refusal: ${failure}`)
    if (failures.length) process.exitCode = 1
  } catch (error) {
    console.error(
      `record route read refusal: ${error instanceof Error ? error.message : String(error)}`,
    )
    process.exitCode = 1
  }
  console.log(`record route reads: ${(performance.now() - started).toFixed(1)} ms`)
}
