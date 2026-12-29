// concern: record-api-client-machine
/** Builds machine rename and retirement requests without knowing local machine state. */

import {
  type MachineNameResolution,
  machineNameResolutionSchema,
} from './machine-name-resolution.ts'
import type { RecordClientRequest } from './record-api-client-paths.ts'

export type RecordMachineClient = {
  resolveMachineName?(shortName: string): Promise<MachineNameResolution>
  listMachineNames?(cursor?: string): Promise<{ names: string[]; nextCursor: string | null }>
  renameMachine?(input: {
    machineId: string
    shortName?: string
    displayName?: string
  }): Promise<{ ok: true }>
  retireMachine?(shortName: string): Promise<{ machineId: string }>
}

export function recordMachineClient(request: RecordClientRequest): RecordMachineClient {
  return {
    resolveMachineName: (shortName) =>
      request(`/v1/machine/name/resolve?shortName=${encodeURIComponent(shortName)}`, {
        schema: (body) => machineNameResolutionSchema.parse(body),
      }),
    listMachineNames: (cursor) =>
      request(`/v1/machine/names${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`),
    renameMachine: (input) =>
      request('/v1/machine/name', { method: 'PUT', body: JSON.stringify(input) }),
    retireMachine: (shortName) =>
      request('/v1/machine/retire', { method: 'POST', body: JSON.stringify({ shortName }) }),
  }
}
