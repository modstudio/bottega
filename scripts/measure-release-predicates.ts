// concern: release-predicate-measurement
/** Counts the registered class C18 tree-release predicates and prints the verb-to-remedy graph with its cycles. */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { PLATFORM_SLUG } from '../shared/brand.ts'
import { PLATFORM_COMMAND_WORDS } from '../shared/command-spellings.ts'

const HOLDER_KINDS = [
  'cursor',
  'live-run',
  'terminal-run',
  'process',
  'branch-checkout',
  'claim-row',
  'cwd',
  'keep-hold',
  'dirty-work',
  'ownership',
  'lease',
  'lock',
  'pointer',
] as const

const releasePredicatesSchema = z.object({
  predicates: z.array(
    z.object({
      id: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/),
      file: z.string().min(1),
      symbol: z.string().regex(/^[A-Za-z_$][\w$]*$/),
      verb: z.string().min(1).nullable(),
      question: z.string().min(1),
      holders: z.array(z.enum(HOLDER_KINDS)),
      remedyVerb: z.string().min(1).nullable(),
      status: z.enum(['pending', 'migrated']),
    }),
  ),
})

export type ReleasePredicate = z.infer<typeof releasePredicatesSchema>['predicates'][number]

type VerbEdge = { from: string; to: string; ids: string[] }

export type ReleasePredicateMeasurement = {
  total: number
  pending: number
  migrated: number
  perHolder: Record<string, number>
  edges: VerbEdge[]
  /** Each cycle is its edges in walk order; the first verb is the one that sorts first. */
  cycles: VerbEdge[][]
  /** Verbs whose refusal names the same verb as its remedy, with the predicate ids. */
  selfRemedies: { verb: string; ids: string[] }[]
  /** Registered predicates with no single verb, so they carry no edge. */
  unattributed: string[]
  broken: string[]
}

function findSelfRemedies(
  predicates: readonly ReleasePredicate[],
): ReleasePredicateMeasurement['selfRemedies'] {
  const byVerb = new Map<string, string[]>()
  for (const { id, verb, remedyVerb } of predicates) {
    if (verb && verb === remedyVerb) byVerb.set(verb, [...(byVerb.get(verb) ?? []), id])
  }
  return [...byVerb]
    .map(([verb, ids]) => ({ verb, ids }))
    .sort((a, b) => a.verb.localeCompare(b.verb))
}

function buildEdges(predicates: readonly ReleasePredicate[]): VerbEdge[] {
  const byPair = new Map<string, VerbEdge>()
  for (const predicate of predicates) {
    const { verb, remedyVerb } = predicate
    // A verb that names itself is a retry, not two verbs naming each other.
    if (!verb || !remedyVerb || verb === remedyVerb) continue
    const key = `${verb}\u0000${remedyVerb}`
    const edge = byPair.get(key) ?? { from: verb, to: remedyVerb, ids: [] }
    edge.ids.push(predicate.id)
    byPair.set(key, edge)
  }
  return [...byPair.values()].sort((a, b) => `${a.from} ${a.to}`.localeCompare(`${b.from} ${b.to}`))
}

/** Every simple cycle, found once from its alphabetically first verb. */
function findCycles(edges: readonly VerbEdge[]): VerbEdge[][] {
  const out = new Map<string, VerbEdge[]>()
  for (const edge of edges) out.set(edge.from, [...(out.get(edge.from) ?? []), edge])
  const nodes = [...new Set(edges.flatMap((edge) => [edge.from, edge.to]))].sort()
  const cycles: VerbEdge[][] = []
  for (const start of nodes) {
    const walk = (node: string, path: VerbEdge[], seen: ReadonlySet<string>): void => {
      for (const edge of out.get(node) ?? []) {
        if (edge.to === start) cycles.push([...path, edge])
        else if (edge.to > start && !seen.has(edge.to))
          walk(edge.to, [...path, edge], new Set([...seen, edge.to]))
      }
    }
    walk(start, [], new Set([start]))
  }
  return cycles
}

/** A file's text, null when it is missing, or the error code when it exists but could not be read. */
export type FileRead = string | null | { unreadable: string }

/**
 * `fileText` maps a repo-relative path to what reading it gave. `knownVerbs` is every spelling a
 * verb or remedy verb may take.
 */
export function measureReleasePredicates(
  predicates: readonly ReleasePredicate[],
  fileText: Readonly<Record<string, FileRead>>,
  knownVerbs: ReadonlySet<string> = new Set(PLATFORM_COMMAND_WORDS),
): ReleasePredicateMeasurement {
  const perHolder: Record<string, number> = Object.fromEntries(
    HOLDER_KINDS.map((kind) => [kind, 0]),
  )
  const broken: string[] = []
  const seenIds = new Set<string>()
  for (const predicate of predicates) {
    for (const holder of new Set(predicate.holders))
      perHolder[holder] = (perHolder[holder] ?? 0) + 1
    if (seenIds.has(predicate.id)) broken.push(`${predicate.id}: id is registered more than once`)
    seenIds.add(predicate.id)
    for (const [field, verb] of [
      ['verb', predicate.verb],
      ['remedyVerb', predicate.remedyVerb],
    ] as const) {
      if (verb && !knownVerbs.has(verb))
        broken.push(`${predicate.id}: ${field} ${verb} is not a ${PLATFORM_SLUG} command`)
    }
    const text = fileText[predicate.file] ?? null
    if (text === null) broken.push(`${predicate.id}: file ${predicate.file} is missing`)
    else if (typeof text === 'object')
      broken.push(`${predicate.id}: file ${predicate.file} could not be read (${text.unreadable})`)
    else if (
      !new RegExp(`(?<![\\w$])${predicate.symbol.replace(/\$/g, '\\$')}(?![\\w$])`).test(text)
    )
      broken.push(`${predicate.id}: symbol ${predicate.symbol} is not in ${predicate.file}`)
  }
  const edges = buildEdges(predicates)
  return {
    total: predicates.length,
    pending: predicates.filter((predicate) => predicate.status === 'pending').length,
    migrated: predicates.filter((predicate) => predicate.status === 'migrated').length,
    perHolder,
    edges,
    cycles: findCycles(edges),
    selfRemedies: findSelfRemedies(predicates),
    unattributed: predicates
      .filter((predicate) => !predicate.verb)
      .map((predicate) => predicate.id),
    broken,
  }
}

export function readReleasePredicates(root: string): ReleasePredicate[] {
  const raw = readFileSync(`${root}scripts/release-predicates.json`, 'utf8')
  return releasePredicatesSchema.parse(JSON.parse(raw)).predicates
}

export function readPredicateFiles(root: string, predicates: readonly ReleasePredicate[]) {
  const texts: Record<string, FileRead> = {}
  for (const { file } of predicates) {
    try {
      texts[file] = readFileSync(`${root}${file}`, 'utf8')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'unknown'
      texts[file] = code === 'ENOENT' ? null : { unreadable: code }
    }
  }
  return texts
}

/** The walk-order verbs of a cycle, closed back to its first verb. */
export function cyclePath(cycle: ReleasePredicateMeasurement['cycles'][number]): string {
  return [...cycle.map((edge) => edge.from), cycle[0]?.from].join(' -> ')
}

const edgeText = (edge: VerbEdge) => `${edge.from} -> ${edge.to} [${edge.ids.join(', ')}]`

function main() {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const predicates = readReleasePredicates(root)
  const result = measureReleasePredicates(predicates, readPredicateFiles(root, predicates))
  console.log(`registered: ${result.total}`)
  console.log(`migrated: ${result.migrated}`)
  console.log(`pending: ${result.pending}`)
  for (const [kind, count] of Object.entries(result.perHolder))
    console.log(`holder ${kind}: ${count}`)
  console.log(`verb-to-remedy edges: ${result.edges.length}`)
  for (const edge of result.edges) console.log(`  ${edgeText(edge)}`)
  console.log(`not in graph (no single verb): ${result.unattributed.length}`)
  for (const self of result.selfRemedies)
    console.log(`self-remedies: ${self.verb} (${self.ids.join(', ')})`)
  console.log(`cycles: ${result.cycles.length}`)
  for (const cycle of result.cycles) {
    console.log(`  ${cyclePath(cycle)}`)
    for (const edge of cycle) console.log(`    ${edgeText(edge)}`)
  }
  if (result.broken.length > 0) {
    for (const line of result.broken) console.error(line)
    process.exit(1)
  }
}

if (import.meta.main) main()
