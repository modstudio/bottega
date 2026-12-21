#!/usr/bin/env bun
// concern: release-predicate-guard
// Class C18: several predicates decide whether a worktree may be opened, released, removed or kept,
// each with its own notion of who holds it, and their refusals name each other's verbs as the
// remedy. This guard stops the class growing: the pending predicates, the edges between release
// verbs, the cycles they form and the entries with no single remedy verb may only shrink against
// scripts/quality/release-predicates.json. It sees only registered predicates
// (scripts/release-predicates.json); a refusal added in code without a register entry escapes it.
// The class has about forty notes and five hundred sightings, found by sweeping. An escape costs a
// new refusal loop shipping unseen until a worker hits it. Measured
// standalone: median 0.04 s of three runs (0.02, 0.04, 0.04), which is why it runs inside
// `bun run check`.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { gitAt } from '../shared/git.ts'
import {
  cyclePath,
  measureReleasePredicates,
  type ReleasePredicate,
  type ReleasePredicateMeasurement,
  readPredicateFiles,
  readReleasePredicates,
} from './measure-release-predicates.ts'

export const baselineSchema = z.object({
  /** Register ids still pending; only shrinks. */
  pending: z.array(z.string()),
  /** Entries with holders and no remedy verb; only shrinks. */
  noSingleRemedy: z.array(z.string()),
  /** Edges from an entry's verb to a remedy verb that is itself a release verb; only shrinks. */
  remedyEdges: z.array(z.object({ entry: z.string(), from: z.string(), to: z.string() })),
  /** Cycles of release verbs, each with why it is still present; only shrinks. */
  cycles: z.array(z.object({ verbs: z.array(z.string()), reason: z.string() })),
})

export type ReleasePredicateBaseline = z.infer<typeof baselineSchema>

const BASELINE_FILE = 'scripts/quality/release-predicates.json'
const REGISTER_FILE = 'scripts/release-predicates.json'

// Stored as verb lists, not rendered paths, so a spelled-out arrow never reads as a shell flag.
const cycleKey = ({ verbs }: { verbs: readonly string[] }) => [...verbs, verbs[0]].join(' -> ')

const edgeKey = (edge: { entry: string; from: string; to: string }) =>
  `${edge.entry}: ${edge.from} -> ${edge.to}`

function shrinkOnly(
  label: string,
  current: ReadonlySet<string>,
  baseline: readonly string[],
  added: (key: string) => string,
  stale: (key: string) => string,
): string[] {
  const recorded = new Set(baseline)
  return [
    ...[...current].filter((key) => !recorded.has(key)).map(added),
    ...baseline.filter((key) => !current.has(key)).map(stale),
  ].map((line) => `${label}: ${line}`)
}

/** Every way the register and its measurement break the baseline; empty when the guard holds. */
export function releasePredicateViolations(
  predicates: readonly ReleasePredicate[],
  measurement: ReleasePredicateMeasurement,
  baseline: ReleasePredicateBaseline,
): string[] {
  const releaseVerbs = new Set(predicates.flatMap(({ verb }) => (verb ? [verb] : [])))
  const edges = measurement.edges
    .filter((edge) => releaseVerbs.has(edge.to))
    .flatMap((edge) => edge.ids.map((entry) => ({ entry, from: edge.from, to: edge.to })))
  const byId = new Map(predicates.map((predicate) => [predicate.id, predicate]))
  return [
    ...measurement.broken.map(
      (line) =>
        `register: ${line}; fix the entry in ${REGISTER_FILE} so it names a real file, symbol and command`,
    ),
    ...shrinkOnly(
      'pending',
      new Set(predicates.filter(({ status }) => status === 'pending').map(({ id }) => id)),
      baseline.pending,
      (id) =>
        `${id} is a pending release predicate the baseline does not list; migrate it onto the holder decision and set its status to migrated in ${REGISTER_FILE} (the baseline never grows)`,
      (id) =>
        byId.has(id)
          ? `${id} is no longer pending; remove it from "pending" in ${BASELINE_FILE}`
          : `${id} is no longer registered; remove it from "pending" in ${BASELINE_FILE}`,
    ),
    ...shrinkOnly(
      'remedy edge',
      new Set(edges.map(edgeKey)),
      baseline.remedyEdges.map(edgeKey),
      (key) =>
        `${key} names a second release verb as the remedy; change the entry's remedyVerb in ${REGISTER_FILE} to the holder's own clearing action (the command that releases what holds it)`,
      (key) =>
        `${key} is no longer in the register; remove it from "remedyEdges" in ${BASELINE_FILE}`,
    ),
    ...shrinkOnly(
      'cycle',
      new Set(measurement.cycles.map(cyclePath)),
      baseline.cycles.map(cycleKey),
      (path) =>
        `${path} is a new cycle of release verbs naming each other; break it by changing one entry's remedyVerb in ${REGISTER_FILE}`,
      (path) =>
        `${path} is no longer produced by the register; remove it from "cycles" in ${BASELINE_FILE}`,
    ),
    ...shrinkOnly(
      'no single remedy',
      new Set(predicates.filter((p) => p.holders.length > 0 && !p.remedyVerb).map(({ id }) => id)),
      baseline.noSingleRemedy,
      (id) =>
        `${id} has holders and no remedyVerb; set its remedyVerb in ${REGISTER_FILE} to the command that clears the holder (the baseline never grows)`,
      (id) =>
        `${id} now has a remedyVerb, no holders, or is gone; remove it from "noSingleRemedy" in ${BASELINE_FILE}`,
    ),
  ]
}

/** Everything the candidate baseline holds that the base revision's baseline did not. */
export function baselineGrowth(
  candidate: ReleasePredicateBaseline,
  base: ReleasePredicateBaseline,
): string[] {
  const grown = (label: string, now: readonly string[], before: readonly string[], edit: string) =>
    now
      .filter((key) => !before.includes(key))
      .map(
        (key) =>
          `${label}: ${key} is in ${BASELINE_FILE} but not in the base revision's; the baseline only shrinks, so ${edit}`,
      )
  return [
    ...grown('pending', candidate.pending, base.pending, 'migrate the entry instead of listing it'),
    ...grown(
      'remedy edge',
      candidate.remedyEdges.map(edgeKey),
      base.remedyEdges.map(edgeKey),
      `change the entry's remedyVerb in ${REGISTER_FILE} to the holder's own clearing action instead of listing the edge`,
    ),
    ...grown(
      'cycle',
      candidate.cycles.map(cycleKey),
      base.cycles.map(cycleKey),
      'break the cycle instead of listing it',
    ),
    ...grown(
      'no single remedy',
      candidate.noSingleRemedy,
      base.noSingleRemedy,
      `set the entry's remedyVerb in ${REGISTER_FILE} instead of listing it`,
    ),
  ]
}

/** The base revision's baseline: null when no base is given or the file is new in the change. */
function baseBaseline(root: string, argv: readonly string[]): ReleasePredicateBaseline | null {
  const base = argv.find((argument) => argument.startsWith('--base='))?.slice(7)
  if (!base) return null
  const commit = gitAt(root, ['rev-parse', '--verify', `${base}^{commit}`])
  if (commit.code !== 0) throw new Error(`cannot resolve base ${base}`)
  const revision = `${commit.stdout.trim()}:${BASELINE_FILE}`
  if (gitAt(root, ['cat-file', '-e', revision]).code !== 0) return null
  const shown = gitAt(root, ['show', revision])
  if (shown.code !== 0) throw new Error(`cannot read ${revision}`)
  return baselineSchema.parse(JSON.parse(shown.stdout))
}

function main(): boolean {
  const root = fileURLToPath(new URL('..', import.meta.url))
  let predicates: ReleasePredicate[]
  let baseline: ReleasePredicateBaseline
  let base: ReleasePredicateBaseline | null
  try {
    predicates = readReleasePredicates(root)
    baseline = baselineSchema.parse(JSON.parse(readFileSync(`${root}${BASELINE_FILE}`, 'utf8')))
    base = baseBaseline(root, process.argv.slice(2))
  } catch (error) {
    // Both files are tracked, so one that cannot be read is a defect in the tree, not a missing input.
    console.error(
      `${REGISTER_FILE} or ${BASELINE_FILE} cannot be read (${error instanceof Error ? error.message : String(error)}); restore the tracked file`,
    )
    return false
  }
  const measurement = measureReleasePredicates(predicates, readPredicateFiles(root, predicates))
  const violations = [
    ...releasePredicateViolations(predicates, measurement, baseline),
    ...(base ? baselineGrowth(baseline, base) : []),
  ]
  for (const violation of violations) console.error(violation)
  if (violations.length > 0) return false
  console.log(
    `check-release-predicates: ok (${measurement.pending} pending, ${measurement.cycles.length} cycles; ${base ? 'baseline checked against the base revision' : 'no base baseline to compare, growth not checked'})`,
  )
  return true
}

if (import.meta.main && !main()) process.exit(1)
