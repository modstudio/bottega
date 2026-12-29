import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { trpc } from './client.ts'
import { isHostedMode } from './hub-mode.ts'
import { hostedTaskInput } from './use-task.ts'

/** A task's related tasks. `address` is the hosted page's task address. */
export function useTaskRelations(key: string, recordId: string, address: string) {
  const hostedMode = isHostedMode()
  const local = useQuery({
    ...trpc.work.taskRelations.queryOptions({ key, recordId }),
    placeholderData: keepPreviousData,
    enabled: !hostedMode,
  })
  const hosted = useQuery({
    ...trpc.record.taskRelations.queryOptions(hostedTaskInput(address)),
    placeholderData: keepPreviousData,
    enabled: hostedMode,
  })
  const query = hostedMode ? hosted : local
  return { relations: query.data, failed: query.isError }
}
