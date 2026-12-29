// concern: doc-search-service
/** Adds local document metadata to the stable semantic-search adapter result. */

import { effectiveDocSummary } from '../../../shared/docs.ts'
import { type DocSearchOutput, DocSearchOutputSchema } from '../../../shared/orch-contract.ts'
import { type DocWriteSpace, readDocs } from './doc-authoritative-read.ts'
import { getDocStore } from './doc-read-store.ts'
import { searchDocs as searchDocIndex } from './doc-search.ts'

type SearchFilter = { scope?: string; subject?: string; includeDrafts?: boolean }
type SearchIndex = typeof searchDocIndex
type DocReader = typeof getDocStore

export async function searchDocs(
  query: string,
  k: number,
  filter: SearchFilter = {},
  searchIndex: SearchIndex = searchDocIndex,
  readDoc: DocReader = getDocStore,
  selected?: DocWriteSpace,
): Promise<DocSearchOutput & { notice?: string }> {
  const output = await searchIndex(
    query,
    k,
    selected ? { ...filter, space: selected.spaceId } : filter,
  )
  const results = await Promise.all(
    output.results.map(async (result) => {
      const doc = selected
        ? (
            await readDocs(
              { scope: result.scope, subject: result.subject, slug: result.slug },
              undefined,
              selected,
            )
          )[0]
        : readDoc(result.scope, result.subject, result.slug)
      return { ...result, ...effectiveDocSummary(doc?.summary, doc?.body ?? '') }
    }),
  )
  const parsed = DocSearchOutputSchema.parse({
    ...output,
    results,
  })
  return output.notice ? { ...parsed, notice: output.notice } : parsed
}
