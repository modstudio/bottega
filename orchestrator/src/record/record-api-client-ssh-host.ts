// concern: record API SSH host client
/** Builds released client requests for the paged signed-host surface. */

import type { SignedSshHostEntry } from '../ssh/ssh-entry.ts'
import type { RecordClientRequest } from './record-api-client-paths.ts'

export type StoredSshHost = Omit<SignedSshHostEntry, 'signature'> & { signature: string }
export type RecordSshHostClient = {
  listSshHosts?(cursor?: string): Promise<{ hosts: StoredSshHost[]; nextCursor: string | null }>
  writeSshHost?(entry: StoredSshHost): Promise<{ ok: true }>
  removeSshHost?(id: string, destinationSpaceId: string): Promise<{ ok: true }>
}

export function recordSshHostClient(request: RecordClientRequest): RecordSshHostClient {
  return {
    listSshHosts: (cursor) =>
      request(`/v1/ssh/hosts${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`),
    writeSshHost: (entry) =>
      request('/v1/ssh/hosts', {
        method: 'PUT',
        body: JSON.stringify(entry),
        destinationSpaceId: entry.spaceId,
      }),
    removeSshHost: (id, destinationSpaceId) =>
      request('/v1/ssh/hosts', {
        method: 'DELETE',
        body: JSON.stringify({ id }),
        destinationSpaceId,
      }),
  }
}
