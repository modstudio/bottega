// concern: config-store-typed-rotation
import type { ConfigValueOpener } from '../../../shared/config-store-read.ts'
import {
  type ConfigValue,
  type ConfigValueRecordClient,
  ConfigValueRecordClientError,
} from './record-client.ts'

export function typedRowsBehind<Row extends Pick<ConfigValue, 'dekId'>>(
  rows: readonly Row[],
  currentId: string,
) {
  return rows.filter((row) => row.dekId !== null && row.dekId !== currentId)
}

export type TypedRotation = ReturnType<typeof typedRotation>

export function typedRotation(record: ConfigValueRecordClient, open: ConfigValueOpener) {
  return {
    list: (destinationSpaceId: string) => record.list({}, { destinationSpaceId }),
    async reseal(
      row: ConfigValue,
      spaceId: string,
      target: () => Promise<{
        id: string
        seal: (row: ConfigValue, value: string) => string
      }>,
    ) {
      const { path, scope, environment, mode, projectId } = row
      const address = { path, scope, environment, mode, projectId }
      const destination = { destinationSpaceId: spaceId }
      for (let attempt = 0; attempt < 2; attempt++) {
        const existing = await record.get(address, destination)
        const key = await target()
        if (existing.dekId === null || existing.dekId === key.id) return false
        const value = await open({ row: existing, spaceId })
        const envelope = key.seal(existing, value)
        const candidate = {
          ...existing,
          envelope,
          dekId: key.id,
          rowVersion: existing.rowVersion + 1,
        }
        if ((await open({ row: candidate, spaceId })) !== value)
          throw new Error('new config envelope failed verification')
        try {
          await record.put(
            {
              ...address,
              variable: existing.variable,
              type: existing.type,
              reachSpaceIds: existing.reachSpaceIds,
              hint: existing.hint,
              dekId: key.id,
              envelope,
              expectedRowVersion: existing.rowVersion,
            },
            destination,
          )
          return true
        } catch (error) {
          if (
            attempt !== 0 ||
            !(error instanceof ConfigValueRecordClientError) ||
            (error.status !== 409 &&
              !(error.status === 422 && error.message.includes('data key is absent or retired')))
          )
            throw error
        }
      }
      return false
    },
  }
}
