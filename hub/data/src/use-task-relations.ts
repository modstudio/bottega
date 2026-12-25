import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { trpc } from './client.ts'
import { isHostedMode } from './hub-mode.ts'

export function useTaskRelations(recordId: string | undefined) {
  return useQuery({
    ...trpc.work.taskRelations.queryOptions({ recordId: recordId ?? '' }),
    placeholderData: keepPreviousData,
    enabled: !isHostedMode() && Boolean(recordId),
  }).data
}
