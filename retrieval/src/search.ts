// concern: retrieval-search
/** Adapts the document corpus and compare-and-swap store to indexed search. */

import { runningInstallRoot } from '../../shared/install-root.ts'
import type { RetrievalDocSearchOutput } from '../../shared/orch-contract.ts'
import { type Chunk, chunkDoc, type DocRow, loadDocCorpus, loadDocRows } from './corpus/chunks.ts'
import { applyRefresh, indexedRows, storedRows } from './index-store.ts'
import {
  boundedSnippet,
  currentContract,
  indexedSearch,
  type SearchClients,
} from './indexed-search.ts'
import { planRefresh } from './refresh-plan.ts'

export async function search(
  query: string,
  k: number,
  options: {
    repositoryRoot?: string
    environment?: NodeJS.ProcessEnv
    databasePath?: string
    clients?: SearchClients
    loadChunks?: (repositoryRoot: string) => Promise<Chunk[]>
    space?: string
    loadRows?: typeof loadDocRows
    scope?: string
    subject?: string
    includeDrafts?: boolean
  } = {},
): Promise<RetrievalDocSearchOutput> {
  const repositoryRoot =
    options.repositoryRoot ??
    runningInstallRoot(import.meta.dir, options.environment ?? process.env)
  const loadRows = options.loadRows ?? loadDocRows
  const selected = options.space
    ? await selectedCorpus(repositoryRoot, options.space, loadRows)
    : null
  let refreshPlan: ReturnType<typeof planRefresh> | undefined
  return indexedSearch(
    query,
    k,
    {
      loadChunks: () =>
        selected
          ? Promise.resolve(selected.refreshRows.flatMap(chunkDoc))
          : (options.loadChunks ?? loadDocCorpus)(repositoryRoot),
      plan: (database, candidates) => {
        const plan = planRefresh(candidates, storedRows(database, 'docs'))
        refreshPlan = plan
        const documents = new Map(
          candidates.map((candidate) => [candidate.chunk.id, candidate.document]),
        )
        return {
          embed: plan.embed.map((candidate) => ({
            ...candidate,
            document: documents.get(candidate.chunk.id)!,
          })),
          unchanged: plan.unchanged.length,
          delete: plan.delete.length,
        }
      },
      apply: (database, _candidates, embedded) => {
        if (!refreshPlan) throw new Error('document refresh was not planned')
        const applied = applyRefresh(database, {
          corpusKey: 'docs',
          delete: refreshPlan.delete,
          upsert: embedded.map((candidate) => ({
            ...candidate,
            observed: candidate.observed ?? null,
          })),
        })
        return {
          embedded: applied.embedded,
          deleted: applied.deleted,
          unchanged: refreshPlan.unchanged.length,
          stale: applied.stale,
        }
      },
      readonlyRefresh: () => ({ embedded: 0, deleted: 0, unchanged: 0, stale: 0 }),
      rows: (database) =>
        indexedRows(database, 'docs')
          .filter(
            (row) =>
              (!selected || selected.currentChunks.get(row.chunkId) === row.text) &&
              row.model === currentContract.model &&
              row.dimension === currentContract.dimension &&
              row.instructionVersion === currentContract.instructionVersion &&
              (options.scope === undefined || row.scope === options.scope) &&
              (options.subject === undefined || row.subject === options.subject) &&
              ((selected?.byAddress.get(docAddress(row))?.status ?? row.status) === 'current' ||
                (options.includeDrafts === true &&
                  (selected?.byAddress.get(docAddress(row))?.status ?? row.status) === 'draft')),
          )
          .map((row) => ({ ...row, id: row.chunkId })),
    },
    (row, scores) => ({
      scope: row.scope,
      subject: row.subject,
      slug: row.slug,
      title: selected?.byAddress.get(docAddress(row))?.title ?? row.title,
      status:
        (selected?.byAddress.get(docAddress(row))?.status ?? row.status) === 'draft'
          ? 'draft'
          : 'current',
      headingPath: JSON.parse(row.headingPath) as string[],
      ...boundedSnippet(row.text),
      ...scores,
    }),
    options,
  )
}

function docAddress(row: Pick<DocRow, 'scope' | 'subject' | 'slug'>): string {
  return `${row.scope}/${row.subject ?? '_'}/${row.slug}`
}

async function selectedCorpus(root: string, space: string, loadRows: typeof loadDocRows) {
  const [refreshRows, typedRows] = await Promise.all([loadRows(root), loadRows(root, space)])
  const byAddress = new Map(typedRows.map((row) => [docAddress(row), row]))
  const ambiguous = new Set<string>()
  for (const row of refreshRows) {
    const address = docAddress(row)
    const selected = byAddress.get(address)
    if (selected && (row.title !== selected.title || row.body !== selected.body))
      ambiguous.add(address)
  }
  for (const address of ambiguous) {
    console.error(
      `skipped ${address}: readable spaces contain different titles or bodies for this document`,
    )
    byAddress.delete(address)
  }
  const currentChunks = new Map(
    [...byAddress.values()].flatMap(chunkDoc).map((chunk) => [chunk.id, chunk.text]),
  )
  return { refreshRows, byAddress, currentChunks }
}
