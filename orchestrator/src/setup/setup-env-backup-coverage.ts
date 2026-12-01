// concern: setup environment backup coverage
/** Proves that a plaintext environment backup holds no value absent elsewhere. */

import {
  ENVIRONMENT_ASSIGNMENT_PATTERN,
  replacementEnvironmentName,
} from './environment-name-migration.ts'

type ParsedAssignment = { name: string; value: string }

export type BackupCoverage =
  | { kind: 'covered' }
  | {
      kind: 'uncovered'
      names: string[]
      differingLines: number
      storeUnread: boolean
    }

function assignment(line: string): ParsedAssignment | null {
  const match = ENVIRONMENT_ASSIGNMENT_PATTERN.exec(line)
  if (!match?.[1]) return null
  return { name: match[1], value: line.slice(match[0].length) }
}

function namesFor(name: string): string[] {
  const replacement = replacementEnvironmentName(name)
  return replacement ? [name, replacement] : [name]
}

function liveAssignments(text: string): Map<string, string[]> {
  const found = new Map<string, string[]>()
  for (const line of text.split(/\r?\n/)) {
    const parsed = assignment(line)
    if (!parsed) continue
    const values = found.get(parsed.name) ?? []
    values.push(parsed.value)
    found.set(parsed.name, values)
  }
  return found
}

function coveredByLive(
  parsed: ParsedAssignment,
  live: ReadonlyMap<string, readonly string[]>,
): boolean {
  return namesFor(parsed.name).some((name) => live.get(name)?.includes(parsed.value))
}

function unquoted(value: string): string {
  if (value.length < 2) return value
  const quote = value[0]
  return (quote === '"' || quote === "'") && value.at(-1) === quote ? value.slice(1, -1) : value
}

function storeCandidates(backup: string, live: string): ParsedAssignment[] {
  const liveValues = liveAssignments(live)
  return backup
    .split(/\r?\n/)
    .map(assignment)
    .filter((parsed): parsed is ParsedAssignment => parsed !== null)
    .filter((parsed) => !coveredByLive(parsed, liveValues))
}

type UncoveredLine = { kind: 'covered' } | { kind: 'name'; name: string } | { kind: 'line' }

function uncoveredLine(
  line: string,
  liveValues: ReadonlyMap<string, readonly string[]>,
  liveLines: ReadonlySet<string>,
  sealed: Readonly<Record<string, string | undefined>> | null,
): UncoveredLine {
  if (line.trim().length === 0) return { kind: 'covered' }
  const parsed = assignment(line)
  if (!parsed) return liveLines.has(line) ? { kind: 'covered' } : { kind: 'line' }
  if (coveredByLive(parsed, liveValues)) return { kind: 'covered' }
  const coveredByStore = sealed
    ? namesFor(parsed.name).some((name) => sealed[name] === unquoted(parsed.value))
    : false
  return coveredByStore ? { kind: 'covered' } : { kind: 'name', name: parsed.name }
}

/** List only own and replacement names for assignments the live file does not cover. */
export function backupStoreNames(backup: string, live: string): string[] {
  return [...new Set(storeCandidates(backup, live).flatMap(({ name }) => namesFor(name)))].sort()
}

/** Decide coverage without filesystem, process, clock, or store access. */
export function backupCoverage(input: {
  backup: string
  live: string
  sealed: Readonly<Record<string, string | undefined>> | null
}): BackupCoverage {
  const liveValues = liveAssignments(input.live)
  const liveLines = new Set(input.live.split(/\r?\n/))
  const names = new Set<string>()
  let differingLines = 0

  for (const line of input.backup.split(/\r?\n/)) {
    const uncovered = uncoveredLine(line, liveValues, liveLines, input.sealed)
    if (uncovered.kind === 'line') differingLines += 1
    if (uncovered.kind === 'name') names.add(uncovered.name)
  }

  if (names.size === 0 && differingLines === 0) return { kind: 'covered' }
  return {
    kind: 'uncovered',
    names: [...names].sort(),
    differingLines,
    storeUnread: input.sealed === null && names.size > 0,
  }
}
