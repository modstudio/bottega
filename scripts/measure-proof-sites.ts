// concern: proof-site-measurement
/** Counts the registered class C5 verdict sites and checks each still names a real file and symbol. */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import * as ts from 'typescript'
import { z } from 'zod'

const SHAPES = [
  'existence-as-relevance',
  'notice-not-refusal',
  'vacuous-truth',
  'unreadable-as-empty',
] as const

const STATUSES = ['pending', 'migrated', 'exempt'] as const

const proofSitesSchema = z.object({
  sites: z.array(
    z.object({
      id: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/),
      file: z.string().min(1),
      symbol: z.string().min(1),
      shape: z.enum(SHAPES),
      status: z.enum(STATUSES),
      note: z.string().min(1),
      proof: z.object({ file: z.string().min(1), test: z.string().min(1) }).optional(),
    }),
  ),
})

export type ProofSite = z.infer<typeof proofSitesSchema>['sites'][number]

export type ProofSiteMeasurement = {
  total: number
  pending: number
  migrated: number
  exempt: number
  /** Migrated sites whose named proof test title is found in the named file. */
  proofFound: number
  perShape: Record<string, number>
  entries: { id: string; fileExists: boolean; symbolFound: boolean }[]
  broken: string[]
}

const TEST_CALLEES = new Set(['test', 'it', 'describe'])

function calleeRoot(expression: ts.Expression): string | undefined {
  if (ts.isIdentifier(expression)) return expression.text
  if (ts.isPropertyAccessExpression(expression)) return calleeRoot(expression.expression)
  return undefined
}

/** Whether `text` calls test, it or describe with exactly `title` as its literal first argument. */
function declaresTest(text: string, title: string): boolean {
  const source = ts.createSourceFile('proof.ts', text, ts.ScriptTarget.Latest, true)
  let found = false
  const visit = (node: ts.Node): void => {
    if (found) return
    if (ts.isCallExpression(node)) {
      const root = calleeRoot(node.expression)
      const first = node.arguments[0]
      if (
        root &&
        TEST_CALLEES.has(root) &&
        first &&
        (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first)) &&
        first.text === title
      )
        found = true
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

/** Whether a Python file defines a function named exactly `title`. */
function declaresPythonTest(text: string, title: string): boolean {
  return new RegExp(
    `^\\s*(?:async\\s+)?def ${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\(`,
    'm',
  ).test(text)
}

/** A migrated site's proof test is found when its named file declares a test with exactly that title. */
export function proofTestFound(
  site: ProofSite,
  fileText: Readonly<Record<string, string | null>>,
): boolean {
  if (site.status !== 'migrated' || !site.proof) return false
  const text = fileText[site.proof.file] ?? ''
  if (site.proof.file.endsWith('.py')) return declaresPythonTest(text, site.proof.test)
  return declaresTest(text, site.proof.test)
}

/** `fileText` maps a repo-relative path to its text, or null when the file is missing. */
export function measureProofSites(
  sites: readonly ProofSite[],
  fileText: Readonly<Record<string, string | null>>,
): ProofSiteMeasurement {
  const perShape: Record<string, number> = Object.fromEntries(SHAPES.map((shape) => [shape, 0]))
  const entries: ProofSiteMeasurement['entries'] = []
  const broken: string[] = []
  for (const site of sites) {
    perShape[site.shape] = (perShape[site.shape] ?? 0) + 1
    const text = fileText[site.file] ?? null
    const fileExists = text !== null
    const symbolFound = text !== null && new RegExp(`\\b${site.symbol}\\b`).test(text)
    entries.push({ id: site.id, fileExists, symbolFound })
    if (!fileExists) broken.push(`${site.id}: file ${site.file} is missing`)
    else if (!symbolFound) broken.push(`${site.id}: symbol ${site.symbol} is not in ${site.file}`)
  }
  const count = (status: ProofSite['status']) => sites.filter((s) => s.status === status).length
  return {
    total: sites.length,
    pending: count('pending'),
    migrated: count('migrated'),
    exempt: count('exempt'),
    proofFound: sites.filter((site) => proofTestFound(site, fileText)).length,
    perShape,
    entries,
    broken,
  }
}

export function readProofSites(root: string): ProofSite[] {
  const raw = readFileSync(`${root}scripts/proof-sites.json`, 'utf8')
  return proofSitesSchema.parse(JSON.parse(raw)).sites
}

export function readSiteFiles(root: string, sites: readonly ProofSite[]) {
  const texts: Record<string, string | null> = {}
  const files = sites.flatMap((site) => [site.file, ...(site.proof ? [site.proof.file] : [])])
  for (const file of files) {
    try {
      texts[file] = readFileSync(`${root}${file}`, 'utf8')
    } catch {
      texts[file] = null
    }
  }
  return texts
}

function main() {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const sites = readProofSites(root)
  const result = measureProofSites(sites, readSiteFiles(root, sites))
  console.log(`registered: ${result.total}`)
  console.log(`migrated: ${result.migrated}`)
  console.log(`pending: ${result.pending}`)
  console.log(`exempt: ${result.exempt}`)
  console.log(`migrated with proof test found: ${result.proofFound}`)
  for (const [shape, count] of Object.entries(result.perShape)) console.log(`${shape}: ${count}`)
  for (const entry of result.entries) {
    console.log(
      `${entry.id}: file ${entry.fileExists ? 'exists' : 'missing'}, symbol ${entry.symbolFound ? 'found' : 'not found'}`,
    )
  }
  if (result.broken.length > 0) {
    for (const line of result.broken) console.error(line)
    process.exit(1)
  }
}

if (import.meta.main) main()
