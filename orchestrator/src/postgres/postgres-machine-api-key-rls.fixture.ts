import { expect, test } from 'bun:test'
import { hostedApiFetch } from '../../../shared/bounded-fetch.ts'
import {
  RECORD_ACTOR_ROLE,
  RECORD_AUTH_ROLE,
  RECORD_READER_ROLE,
} from '../../../shared/record/schema.ts'
import { tracedRecordFetch } from '../../../shared/record-call-trace.ts'
import { recordRequestHeaders } from '../../../shared/record-request-headers.ts'
import type { PsqlResult } from '../../test/fixtures/postgres-rls.ts'
import { machineCredentialName } from '../record/record-machine-credentials.ts'

type MachineApiKeyProof = {
  apiUrl(): string
  token(): string
  otherToken(): string
  userId(): string
  otherUserId(): string
  spaceId(): string
  machineKeyId: string
  prepareOtherMember(): Promise<void>
  removeOtherMember(): Promise<void>
  psql(user: string, password: string, source: string): PsqlResult
  succeeds(user: string, password: string, source: string): string
}

const proofRequest = (url: string, init: RequestInit = {}) =>
  tracedRecordFetch(url, init, hostedApiFetch)

async function mintCredential(proof: MachineApiKeyProof, token: string) {
  const response = await proofRequest(`${proof.apiUrl()}/v1/config/machine-credentials`, {
    method: 'POST',
    headers: recordRequestHeaders({
      bearerToken: token,
      headers: { 'content-type': 'application/json' },
    }),
    body: JSON.stringify({ machineId: proof.machineKeyId, spaceId: proof.spaceId() }),
  })
  expect(response.status).toBe(201)
  return (await response.json()) as { id: string; key: string }
}

function registerMachineApiKeyVerificationProof(proof: MachineApiKeyProof): void {
  test('machine API keys verify through FORCE RLS and update lastRequest without requestCount', async () => {
    const minted = await mintCredential(proof, proof.token())

    const whoami = await proofRequest(`${proof.apiUrl()}/v1/whoami`, {
      headers: recordRequestHeaders({ apiKey: minted.key }),
    })
    expect(whoami.status).toBe(200)
    expect(await whoami.json()).toMatchObject({
      activeSpaceId: proof.spaceId(),
      machine: machineCredentialName(proof.machineKeyId),
      user: { id: proof.userId() },
    })
    const usage = proof.succeeds(
      RECORD_AUTH_ROLE,
      'auth-password',
      `SELECT (last_request IS NOT NULL)::text || '|' || request_count::text FROM apikey WHERE id='${minted.id}'::uuid`,
    )
    expect(usage).toBe('true|0')
    for (const [role, password] of [
      [RECORD_ACTOR_ROLE, 'actor-password'],
      [RECORD_READER_ROLE, 'reader-password'],
    ] as const) {
      expect(proof.psql(role, password, 'SELECT id FROM apikey').code).not.toBe(0)
    }

    const replacementResponse = await proofRequest(
      `${proof.apiUrl()}/v1/config/machine-credentials`,
      {
        method: 'POST',
        headers: recordRequestHeaders({
          bearerToken: proof.token(),
          headers: { 'content-type': 'application/json' },
        }),
        body: JSON.stringify({ machineId: proof.machineKeyId, spaceId: proof.spaceId() }),
      },
    )
    expect(replacementResponse.status).toBe(201)
    const replacement = (await replacementResponse.json()) as { key: string }
    expect(
      (
        await proofRequest(`${proof.apiUrl()}/v1/whoami`, {
          headers: recordRequestHeaders({ apiKey: minted.key }),
        })
      ).status,
    ).toBe(401)

    const deleted = await proofRequest(
      `${proof.apiUrl()}/v1/config/machine-credentials/${encodeURIComponent(proof.machineKeyId)}`,
      { method: 'DELETE', headers: recordRequestHeaders({ apiKey: replacement.key }) },
    )
    expect([deleted.status, await deleted.json()]).toEqual([200, { deleted: true }])
    expect(
      (
        await proofRequest(`${proof.apiUrl()}/v1/whoami`, {
          headers: recordRequestHeaders({ apiKey: replacement.key }),
        })
      ).status,
    ).toBe(401)
  })

}

function registerMachineApiKeyDeletionProof(proof: MachineApiKeyProof): void {
  test('another member of the space deletes a machine credential and its key stops verifying', async () => {
    await proof.prepareOtherMember()
    try {
      const minted = await mintCredential(proof, proof.token())
      const deleted = await proofRequest(
        `${proof.apiUrl()}/v1/config/machine-credentials/${encodeURIComponent(proof.machineKeyId)}`,
        { method: 'DELETE', headers: recordRequestHeaders({ bearerToken: proof.otherToken() }) },
      )
      expect([deleted.status, await deleted.json()]).toEqual([200, { deleted: true }])
      expect(
        (
          await proofRequest(`${proof.apiUrl()}/v1/whoami`, {
            headers: recordRequestHeaders({ apiKey: minted.key }),
          })
        ).status,
      ).toBe(401)
    } finally {
      await proof.removeOtherMember()
    }
  })
}

function registerMachineApiKeyReplacementProof(proof: MachineApiKeyProof): void {
  test('another member re-minting a machine credential leaves exactly one key owned by them', async () => {
    await proof.prepareOtherMember()
    try {
      const original = await mintCredential(proof, proof.token())
      const replacement = await mintCredential(proof, proof.otherToken())
      expect(
        (
          await proofRequest(`${proof.apiUrl()}/v1/whoami`, {
            headers: recordRequestHeaders({ apiKey: original.key }),
          })
        ).status,
      ).toBe(401)
      expect(
        proof.succeeds(
          RECORD_AUTH_ROLE,
          'auth-password',
          `SELECT count(*)::text || '|' || min(reference_id)::text FROM apikey WHERE name='${machineCredentialName(proof.machineKeyId)}' AND metadata::jsonb->>'spaceId'='${proof.spaceId()}'`,
        ),
      ).toBe(`1|${proof.otherUserId()}`)
      expect(replacement.key).toBeString()
    } finally {
      await proofRequest(
        `${proof.apiUrl()}/v1/config/machine-credentials/${encodeURIComponent(proof.machineKeyId)}`,
        { method: 'DELETE', headers: recordRequestHeaders({ bearerToken: proof.otherToken() }) },
      )
      await proof.removeOtherMember()
    }
  })
}

export function registerMachineApiKeyRlsProof(proof: MachineApiKeyProof): void {
  registerMachineApiKeyVerificationProof(proof)
  registerMachineApiKeyDeletionProof(proof)
  registerMachineApiKeyReplacementProof(proof)
}
