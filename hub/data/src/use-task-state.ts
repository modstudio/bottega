import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { trpc } from './client.ts'
import { isHostedMode } from './hub-mode.ts'
import { hostedTaskInput } from './use-task.ts'

/** A task's decisions and working state. `address` is the hosted page's task address. */
export function useTaskState(key: string, address: string) {
  const hostedMode = isHostedMode()
  const local = useQuery({
    ...trpc.context.taskState.queryOptions({ key }),
    placeholderData: keepPreviousData,
    enabled: !hostedMode,
  })
  const hosted = useQuery({
    ...trpc.record.taskState.queryOptions(hostedTaskInput(address)),
    placeholderData: keepPreviousData,
    enabled: hostedMode,
  })
  const query = hostedMode ? hosted : local
  return { items: query.data?.items ?? [], failed: query.isError }
}
