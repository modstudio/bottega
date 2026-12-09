#!/usr/bin/env bun
/**
 * Flags macOS-only production assumptions unless a platform condition is within
 * eight lines. The bounded textual window catches nearby shell and TypeScript
 * branches without putting a parser on the static-gate path.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startBoundedSync } from '../shared/bounded-process.ts'
import { gitAt } from '../shared/git.ts'
import { LAUNCHD_TEMPLATE_OWNERS } from '../shared/launchd-owners.ts'

const PLATFORM_GUARD_WINDOW_LINES = 8

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const MANIFEST_PATH = 'scripts/platform-assumptions.json'
const MACOS_CONSTRUCT_SOURCES = [
  String.raw`\blaunchctl\b`,
  String.raw`\bbrew\s+install\b`,
  String.raw`\bplutil\b`,
  String.raw`\bosascript\b`,
  String.raw`\bstat\s+-f\b`,
  String.raw`\bopen\s+-`,
  String.raw`(?:~\/|\$HOME\/|__HOME__\/|\/)Library\/`,
] as const
const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const WRONG_PLATFORM_REMEDY_SOURCE = String.raw`\b(?:(?:${LAUNCHD_TEMPLATE_OWNERS.map(
  ({ command }) => escapeRegex(command),
).join('|')})\b|launchdOwnerCommand\s*\()`
const MACOS_CONSTRUCTS = MACOS_CONSTRUCT_SOURCES.map((source) => new RegExp(source, 'i'))
const WRONG_PLATFORM_REMEDY = new RegExp(WRONG_PLATFORM_REMEDY_SOURCE)
export const PLATFORM_ASSUMPTION_DETECTORS = [...MACOS_CONSTRUCTS, WRONG_PLATFORM_REMEDY]
export const PLATFORM_ASSUMPTION_SEARCH_PATTERN = PLATFORM_ASSUMPTION_DETECTORS.map(
  ({ source }) => source,
).join('|')
const PLATFORM_GUARD =
  /process\.platform|\b(?:os\.)?platform\s*\(|\buname\b|\bcase\b[^\n]*(?:darwin|linux)|\b(?:darwin|linux)\b\s*:|(?:===?|!==?)\s*['"](?:darwin|linux)['"]|['"](?:darwin|linux)['"]\s*(?:===?|!==?)|\b(?:darwin|linux)\b\s*\)/i

const PLATFORM_FINDING_KINDS = ['macosConstruct', 'wrongPlatformRemedy'] as const
type PlatformFindingKind = (typeof PLATFORM_FINDING_KINDS)[number]
export type PlatformFinding = {
  file: string
  line: number
  kind: PlatformFindingKind
  text: string
}
export type PlatformAssumptionsManifest = {
  exemptions: Record<string, string>
  baseline: Record<string, Partial<Record<PlatformFindingKind, number>>>
}

function productionFile(path: string): boolean {
  return (
    !/(^|\/)(?:fixtures?|test-data)(\/|$)/i.test(path) &&
    !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path) &&
    !/\.(?:md|mdx)$/.test(path) &&
    path !== 'bun.lock' &&
    !path.endsWith('/package.json') &&
    path !== 'package.json'
  )
}

function guarded(lines: readonly string[], index: number): boolean {
  const first = Math.max(0, index - PLATFORM_GUARD_WINDOW_LINES)
  const last = Math.min(lines.length - 1, index + PLATFORM_GUARD_WINDOW_LINES)
  for (let line = first; line <= last; line += 1) {
    if (PLATFORM_GUARD.test(lines[line]!)) return true
  }
  return false
}

/** Find unguarded platform assumptions in production text. */
export function platformAssumptionFindings(
  files: Readonly<Record<string, string>>,
  exemptions: Readonly<Record<string, string>>,
): PlatformFinding[] {
  const findings: PlatformFinding[] = []
  for (const [file, text] of Object.entries(files).sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    if (
      !productionFile(file) ||
      file.endsWith('.plist.template') ||
      Object.hasOwn(exemptions, file)
    )
      continue
    const lines = text.split(/\r?\n/)
    for (const [index, line] of lines.entries()) {
      if (guarded(lines, index)) continue
      if (MACOS_CONSTRUCTS.some((pattern) => pattern.test(line))) {
        findings.push({ file, line: index + 1, kind: 'macosConstruct', text: line.trim() })
      }
      if (WRONG_PLATFORM_REMEDY.test(line)) {
        findings.push({ file, line: index + 1, kind: 'wrongPlatformRemedy', text: line.trim() })
      }
    }
  }
  return findings
}

function findingCounts(findings: readonly PlatformFinding[]) {
  const counts: Record<string, Partial<Record<PlatformFindingKind, number>>> = {}
  for (const finding of findings) {
    if (!counts[finding.file]) counts[finding.file] = {}
    const file = counts[finding.file]!
    file[finding.kind] = (file[finding.kind] ?? 0) + 1
  }
  return counts
}

function exemptionViolations(
  manifest: PlatformAssumptionsManifest,
  coveredFiles: ReadonlySet<string>,
): string[] {
  return Object.entries(manifest.exemptions).flatMap(([file, reason]) => {
    if (!reason.trim()) return [`${file}: macOS-only exemption reason must not be empty`]
    if (!coveredFiles.has(file)) {
      return [`${file}: macOS-only exemption is stale; remove it from ${MANIFEST_PATH}`]
    }
    return []
  })
}

function newFindingViolations(
  findings: readonly PlatformFinding[],
  manifest: PlatformAssumptionsManifest,
): string[] {
  const violations: string[] = []
  const seen = new Map<string, number>()
  for (const finding of findings) {
    const allowed = manifest.baseline[finding.file]?.[finding.kind] ?? 0
    const identity = `${finding.file}\0${finding.kind}`
    const ordinal = (seen.get(identity) ?? 0) + 1
    seen.set(identity, ordinal)
    if (ordinal > allowed) {
      violations.push(
        `${finding.file}:${finding.line}: unguarded ${finding.kind === 'macosConstruct' ? 'macOS-only construct' : 'wrong-platform installer remedy'}: ${finding.text}; add a platform check within ${PLATFORM_GUARD_WINDOW_LINES} lines, or a reasoned entry in ${MANIFEST_PATH} for a file that is macOS-only by design`,
      )
    }
  }
  return violations
}

function staleBaselineViolations(
  counts: ReturnType<typeof findingCounts>,
  manifest: PlatformAssumptionsManifest,
): string[] {
  const violations: string[] = []
  for (const [file, baseline] of Object.entries(manifest.baseline)) {
    for (const kind of PLATFORM_FINDING_KINDS) {
      const allowed = baseline[kind] ?? 0
      const actual = counts[file]?.[kind] ?? 0
      if (actual < allowed) {
        violations.push(
          `${file}: ${kind} baseline shrank from ${allowed} to ${actual}; lower ${MANIFEST_PATH}`,
        )
      }
    }
  }
  return violations
}

function baselineGrowthViolations(
  manifest: PlatformAssumptionsManifest,
  baseManifest: PlatformAssumptionsManifest | null,
): string[] {
  if (!baseManifest) return []
  const violations: string[] = []
  for (const [file, baseline] of Object.entries(manifest.baseline)) {
    for (const kind of PLATFORM_FINDING_KINDS) {
      const previous = baseManifest.baseline[file]?.[kind] ?? 0
      const candidate = baseline[kind] ?? 0
      if (candidate > previous) {
        violations.push(
          `${file}: ${kind} baseline may only shrink; candidate ${candidate} exceeds base ${previous}`,
        )
      }
    }
  }
  return violations
}

/** Refuse new findings, stale baseline counts, empty exemptions, and baseline growth. */
export function platformAssumptionViolations(
  findings: readonly PlatformFinding[],
  manifest: PlatformAssumptionsManifest,
  baseManifest: PlatformAssumptionsManifest | null,
  coveredFiles: ReadonlySet<string> = new Set(),
): string[] {
  return [
    ...exemptionViolations(manifest, coveredFiles),
    ...newFindingViolations(findings, manifest),
    ...staleBaselineViolations(findingCounts(findings), manifest),
    ...baselineGrowthViolations(manifest, baseManifest),
  ]
}

function candidateFiles(): string[] {
  const result = startBoundedSync(
    ['rg', '-l', '-0', '-i', PLATFORM_ASSUMPTION_SEARCH_PATTERN, '.'],
    { budget: 'process-table', cwd: ROOT },
  )
  if (result.exitCode !== 0 && result.exitCode !== 1) {
    throw new Error('could not search production files; install ripgrep, then rerun bun run check')
  }
  return result.stdout
    .split('\0')
    .map((path) => path.replace(/^\.\//, ''))
    .filter((path) => path && productionFile(path))
    .sort()
}

export function manifestAtBase(base: string): PlatformAssumptionsManifest | null {
  const commit = gitAt(ROOT, ['cat-file', '-e', `${base}^{commit}`])
  if (commit.code !== 0) {
    throw new Error(
      `could not resolve base commit ${base}; git fetch origin main, then rerun with a resolvable --base`,
    )
  }
  const result = gitAt(ROOT, ['show', `${base}:${MANIFEST_PATH}`])
  if (result.code !== 0) {
    if (
      result.stderr.includes('does not exist in') ||
      result.stderr.includes('exists on disk, but not in')
    )
      return null
    const detail = result.timedOut
      ? `git show ${base}:${MANIFEST_PATH} exceeded its bounded-call deadline`
      : result.stderr.trim() || `git show exited ${result.code}`
    throw new Error(`could not read the base platform-assumptions manifest at ${base}: ${detail}`)
  }
  return JSON.parse(result.stdout) as PlatformAssumptionsManifest
}

function parseBase(argv: readonly string[]): string {
  const base = argv.find((argument) => argument.startsWith('--base='))?.slice('--base='.length)
  if (!base || argv.length !== 1) {
    throw new Error('usage: check-platform-assumptions.ts --base=<commit>')
  }
  return base
}

if (import.meta.main) {
  try {
    const startedAt = performance.now()
    const base = parseBase(Bun.argv.slice(2))
    const manifest = JSON.parse(
      readFileSync(resolve(ROOT, MANIFEST_PATH), 'utf8'),
    ) as PlatformAssumptionsManifest
    const files = Object.fromEntries(
      candidateFiles().map((file) => [file, readFileSync(resolve(ROOT, file), 'utf8')]),
    )
    const findings = platformAssumptionFindings(files, manifest.exemptions)
    const violations = platformAssumptionViolations(
      findings,
      manifest,
      manifestAtBase(base),
      new Set(Object.keys(files)),
    )
    for (const violation of violations) console.error(violation)
    if (violations.length) process.exit(1)
    const elapsedMs = performance.now() - startedAt
    if (elapsedMs >= 1_000) {
      console.error(
        `check-platform-assumptions: failed (${elapsedMs.toFixed(0)}ms exceeded 1000ms budget)`,
      )
      process.exit(1)
    }
    console.log(
      `check-platform-assumptions: ok (${findings.length} baselined findings in ${elapsedMs.toFixed(0)}ms / 1000ms budget)`,
    )
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
