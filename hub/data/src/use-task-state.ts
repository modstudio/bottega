import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { trpc } from './client.ts'
import { isHostedMode } from './hub-mode.ts'

/** A task's decisions and working state. The hosted hub does not serve them yet. */
export function useTaskState(key: string) {
  const query = useQuery({
    ...trpc.context.taskState.queryOptions({ key }),
    placeholderData: keepPreviousData,
    enabled: !isHostedMode(),
  })
  return { items: query.data?.items ?? [], failed: query.isError }
}
