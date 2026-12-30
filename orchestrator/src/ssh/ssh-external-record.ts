// concern: signed external-login record mutations and read-back
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { readMachineSigningKey } from '../../../shared/machine-signing-key.ts'
import {
  type SerializedSshHostEntry,
  serializeSshHostEntry,
  type UnsignedSshHostEntry,
} from '../../../shared/ssh-host-entry.ts'
import { verifiedTrustLogForSpace } from '../../../shared/trust-log-keys.ts'
import { hostedConfigClient } from '../config/hosted-config-call-outcome.ts'
import type { RecordApiClient } from '../record/record-api-client.ts'
import { signSshHostEntry } from './ssh-entry.ts'
import type { RecordResult } from './ssh-key-transaction.ts'
import { type ListedSshHost, listAcceptedSshHosts } from './ssh-list.ts'
import { publishingAuthority } from './ssh-publishing-authority.ts'

export function unverifiedRemovalError(destination: string, writeError: string | undefined) {
  const detail = writeError ? ` (record write failed: ${writeError})` : ''
  return new Error(
    `cannot verify record removal${detail}; retry ${PLATFORM_SLUG} ssh remove ${destination} --forget`,
  )
}

export async function externalRecord(client: RecordApiClient) {
  const { spaceId, signer, signing } = await publishingAuthority({
    client,
    signingKey: () => readMachineSigningKey(process.env),
    trustState: async (space) =>
      (await verifiedTrustLogForSpace(hostedConfigClient(), space, process.env)).state,
  })
  return {
    spaceId,
    prepare(previous: SerializedSshHostEntry | undefined, next: UnsignedSshHostEntry | null) {
      const signedAt = Date.now()
      if (next && previous && signedAt <= previous.signedAt)
        throw new Error(
          `SSH host update refused: signed time must be later; correct the clock and retry ${PLATFORM_SLUG} ssh list`,
        )
      if ((next && !client.writeSshHost) || (!next && !client.removeSshHost))
        throw new Error('hosted record does not support SSH host writes; update the record service')
      const signed = next
        ? serializeSshHostEntry(
            signSshHostEntry(
              {
                ...next,
                spaceId,
                signer,
                signedAt,
              },
              signing.privateKey,
            ),
          )
        : null
      const id = signed?.id ?? previous!.id
      return () =>
        settleExternalRecord({
          id,
          signed,
          write: () => (signed ? client.writeSshHost!(signed) : client.removeSshHost!(id, spaceId)),
          read: () => listAcceptedSshHosts(client),
        })
    },
  }
}

export async function settleExternalRecord(input: {
  id: string
  signed: SerializedSshHostEntry | null
  write(): Promise<unknown>
  read(): Promise<ListedSshHost[]>
}): Promise<RecordResult> {
  let writeError: string | undefined
  try {
    await input.write()
  } catch (error) {
    // The server may have applied the request before the connection failed.
    writeError = (error instanceof Error ? error.message : String(error))
      .replace(/[\r\n]+/g, ' ')
      .trim()
  }
  const outcome = await readOutcome(input)
  return outcome === 'written' ? { outcome } : { outcome, writeError }
}

async function readOutcome({
  id,
  signed,
  read,
}: {
  id: string
  signed: SerializedSshHostEntry | null
  read(): Promise<ListedSshHost[]>
}): Promise<RecordResult['outcome']> {
  try {
    const found = (await read()).find((entry) => entry.id === id)
    if (!signed) return found ? 'absent' : 'written'
    if (!found) return 'absent'
    if (found.status === 'refused') return 'unknown'
    return found.signature === signed.signature ? 'written' : 'absent'
  } catch {
    return 'unknown'
  }
}

export function entryFields(entry: SerializedSshHostEntry): UnsignedSshHostEntry {
  const { signature: _signature, ...fields } = entry
  return fields
}
