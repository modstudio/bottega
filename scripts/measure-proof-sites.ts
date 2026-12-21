// concern: proof-site-measurement
/** Counts the registered class C5 verdict sites and checks each still names a real file and symbol. */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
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
    }),
  ),
})

export type ProofSite = z.infer<typeof proofSitesSchema>['sites'][number]

export type ProofSiteMeasurement = {
  total: number
  pending: number
  perShape: Record<string, number>
  entries: { id: string; fileExists: boolean; symbolFound: boolean }[]
  broken: string[]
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
  return {
    total: sites.length,
    pending: sites.filter((site) => site.status === 'pending').length,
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
  for (const { file } of sites) {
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
  console.log(`total: ${result.total}`)
  console.log(`pending: ${result.pending}`)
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
