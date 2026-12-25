import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { trpc } from './client.ts'
import { isHostedMode } from './hub-mode.ts'

export function useTaskRelations(key: string, recordId: string) {
  const query = useQuery({
    ...trpc.work.taskRelations.queryOptions({ key, recordId }),
    placeholderData: keepPreviousData,
    enabled: !isHostedMode(),
  })
  return { relations: query.data, failed: query.isError }
}
