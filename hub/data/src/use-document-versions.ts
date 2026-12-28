import { useInfiniteQuery } from '@tanstack/react-query'
import { trpc } from './client.ts'
import { isHostedMode } from './hub-mode.ts'

export type OpenDocument = { id: string; label: string; project: string | null }

/** The previous versions of one open document, newest first; null reads nothing. */
export function useDocumentVersions(taskKey: string, document: OpenDocument | null) {
  const hostedMode = isHostedMode()
  const separator = taskKey.indexOf(':')
  const spaceId = separator > 0 ? taskKey.slice(0, separator) : undefined
  const next = { getNextPageParam: (page: { nextCursor: string | null }) => page.nextCursor }
  const local = useInfiniteQuery({
    ...trpc.work.documentVersions.infiniteQueryOptions(
      { label: document?.label ?? '', project: document?.project ?? undefined },
      next,
    ),
    enabled: !hostedMode && document !== null,
  })
  const hosted = useInfiniteQuery({
    ...trpc.record.documentVersions.infiniteQueryOptions({ id: document?.id ?? '', spaceId }, next),
    enabled: hostedMode && document !== null,
  })
  const query = hostedMode ? hosted : local
  return {
    versions: query.data?.pages.flatMap((page) => page.versions) ?? [],
    loading: query.isLoading,
    error: query.error?.message ?? null,
    more: query.hasNextPage ? () => void query.fetchNextPage() : undefined,
  }
}
