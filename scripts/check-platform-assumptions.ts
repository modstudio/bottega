#!/usr/bin/env bun
/**
 * Flags macOS-only production assumptions unless a platform condition is within
 * eight lines. The bounded textual window catches nearby shell and TypeScript
 * branches without putting a parser on the static-gate path.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gitAt } from '../shared/git.ts'

export const PLATFORM_GUARD_WINDOW_LINES = 8

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const MANIFEST_PATH = 'scripts/platform-assumptions.json'
const MACOS_CONSTRUCTS = [
  /\blaunchctl\b/i,
  /\bbrew\s+install\b/i,
  /\bplutil\b/i,
  /\bosascript\b/i,
  /\bstat\s+-f\b/i,
  /\bopen\s+-/i,
  /(?:~\/|\$HOME\/|__HOME__\/|\/)Library\//i,
] as const
const WRONG_PLATFORM_REMEDY = /\b(?:ops\/install\.sh|hub\/bin\/install-launchd\.sh)\b/
const PLATFORM_GUARD =
  /process\.platform|\b(?:os\.)?platform\s*\(|\buname\b|\bcase\b[^\n]*(?:darwin|linux)|\b(?:darwin|linux)\b\s*:|(?:===?|!==?)\s*['"](?:darwin|linux)['"]|['"](?:darwin|linux)['"]\s*(?:===?|!==?)|\b(?:darwin|linux)\b\s*\)/i

export type PlatformFindingKind = 'macosConstruct' | 'wrongPlatformRemedy'
export type PlatformFinding = { file: string; line: number; kind: PlatformFindingKind; text: string }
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
    if (!productionFile(file) || Object.hasOwn(exemptions, file)) continue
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
    const file = (counts[finding.file] ??= {})
    file[finding.kind] = (file[finding.kind] ?? 0) + 1
  }
  return counts
}

/** Refuse new findings, stale baseline counts, empty exemptions, and baseline growth. */
export function platformAssumptionViolations(
  findings: readonly PlatformFinding[],
  manifest: PlatformAssumptionsManifest,
  baseManifest: PlatformAssumptionsManifest | null,
): string[] {
  const violations: string[] = []
  const counts = findingCounts(findings)
  for (const [file, reason] of Object.entries(manifest.exemptions)) {
    if (!reason.trim()) violations.push(`${file}: macOS-only exemption reason must not be empty`)
  }
  for (const finding of findings) {
    const allowed = manifest.baseline[finding.file]?.[finding.kind] ?? 0
    const ordinal = findings
      .filter(
        (candidate) =>
          candidate.file === finding.file &&
          candidate.kind === finding.kind &&
          candidate.line <= finding.line,
      )
      .length
    if (ordinal > allowed) {
      violations.push(
        `${finding.file}:${finding.line}: unguarded ${finding.kind === 'macosConstruct' ? 'macOS-only construct' : 'wrong-platform installer remedy'}: ${finding.text}`,
      )
    }
  }
  for (const [file, baseline] of Object.entries(manifest.baseline)) {
    for (const kind of ['macosConstruct', 'wrongPlatformRemedy'] as const) {
      const allowed = baseline[kind] ?? 0
      const actual = counts[file]?.[kind] ?? 0
      if (actual < allowed) {
        violations.push(
          `${file}: ${kind} baseline shrank from ${allowed} to ${actual}; lower ${MANIFEST_PATH}`,
        )
      }
    }
  }
  if (baseManifest) {
    for (const [file, baseline] of Object.entries(manifest.baseline)) {
      for (const kind of ['macosConstruct', 'wrongPlatformRemedy'] as const) {
        const previous = baseManifest.baseline[file]?.[kind] ?? 0
        const candidate = baseline[kind] ?? 0
        if (candidate > previous) {
          violations.push(
            `${file}: ${kind} baseline may only shrink; candidate ${candidate} exceeds base ${previous}`,
          )
        }
      }
    }
  }
  return violations
}

function candidateFiles(): string[] {
  const result = Bun.spawnSync(
    [
      'rg',
      '-l',
      '-0',
      '-i',
      String.raw`\blaunchctl\b|\bbrew\s+install\b|\bplutil\b|\bosascript\b|\bstat\s+-f\b|\bopen\s+-|(?:~\/|\$HOME\/|__HOME__\/|\/)Library\/|\b(?:ops\/install\.sh|hub\/bin\/install-launchd\.sh)\b`,
      '.',
    ],
    { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' },
  )
  if (result.exitCode !== 0 && result.exitCode !== 1) {
    throw new Error(`could not search production files: ${result.stderr.toString().trim()}`)
  }
  return result.stdout
    .toString()
    .split('\0')
    .map((path) => path.replace(/^\.\//, ''))
    .filter((path) => path && productionFile(path))
    .sort()
}

function manifestAtBase(base: string): PlatformAssumptionsManifest | null {
  const result = gitAt(ROOT, ['show', `${base}:${MANIFEST_PATH}`])
  if (result.code !== 0) return null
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
    const violations = platformAssumptionViolations(findings, manifest, manifestAtBase(base))
    for (const violation of violations) console.error(violation)
    if (violations.length) process.exit(1)
    const elapsedMs = performance.now() - startedAt
    console.log(
      `check-platform-assumptions: ok (${findings.length} baselined findings in ${elapsedMs.toFixed(0)}ms / 1000ms budget)`,
    )
    if (elapsedMs >= 1_000) process.exit(1)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
