import { expect, test } from 'bun:test'
import { boundedFetch } from '../../../shared/bounded-fetch.ts'
import {
  RECORD_ACTOR_ROLE,
  RECORD_AUTH_ROLE,
  RECORD_READER_ROLE,
} from '../../../shared/record/schema.ts'
import { tracedRecordFetch } from '../../../shared/record-call-trace.ts'
import { recordRequestHeaders } from '../../../shared/record-request-headers.ts'
import type { PsqlResult } from '../../test/fixtures/postgres-rls.ts'

type MachineApiKeyProof = {
  apiUrl(): string
  token(): string
  userId(): string
  spaceId(): string
  machineKeyId: string
  psql(user: string, password: string, source: string): PsqlResult
  succeeds(user: string, password: string, source: string): string
}

const proofFetch = boundedFetch('hosted-api')
const proofRequest = (url: string, init: RequestInit = {}) =>
  tracedRecordFetch(url, init, proofFetch)

export function registerMachineApiKeyRlsProof(proof: MachineApiKeyProof): void {
  test('machine API keys verify through FORCE RLS and update lastRequest without requestCount', async () => {
    const mintedResponse = await proofRequest(`${proof.apiUrl()}/v1/config/machine-credentials`, {
      method: 'POST',
      headers: recordRequestHeaders({
        bearerToken: proof.token(),
        headers: { 'content-type': 'application/json' },
      }),
      body: JSON.stringify({ machineId: proof.machineKeyId, spaceId: proof.spaceId() }),
    })
    expect(mintedResponse.status).toBe(201)
    const minted = (await mintedResponse.json()) as { id: string; key: string }

    const whoami = await proofRequest(`${proof.apiUrl()}/v1/whoami`, {
      headers: recordRequestHeaders({ apiKey: minted.key }),
    })
    expect(whoami.status).toBe(200)
    expect(await whoami.json()).toMatchObject({
      activeSpaceId: proof.spaceId(),
      machine: `machine:${proof.machineKeyId}`,
      user: { id: proof.userId() },
    })
    const usage = proof.succeeds(
      RECORD_AUTH_ROLE,
      'auth-password',
      `SELECT (last_request IS NOT NULL)::text || '|' || request_count::text FROM apikey WHERE id='${minted.id}'`,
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
