import { expect, test } from 'bun:test'
import { hostedApiFetch } from '../../../shared/bounded-fetch.ts'
import {
  newRecordId,
  RECORD_ACTOR_ROLE,
  RECORD_AUTH_ROLE,
  RECORD_READER_ROLE,
} from '../../../shared/record/schema.ts'
import { tracedRecordFetch } from '../../../shared/record-call-trace.ts'
import { recordRequestHeaders } from '../../../shared/record-request-headers.ts'
import type { PsqlResult } from '../../test/fixtures/postgres-rls.ts'
import { setActiveRecordSpaceForSession } from '../record/record-auth.ts'
import {
  machineCredentialName,
  mintMachineCredential,
} from '../record/record-machine-credentials.ts'

type MachineApiKeyProof = {
  apiUrl(): string
  actorUrl(): string
  authUrl(): string
  token(): string
  otherToken(): string
  userId(): string
  otherUserId(): string
  spaceId(): string
  otherSpaceId(): string
  machineKeyId: string
  psql(user: string, password: string, source: string): PsqlResult
  succeeds(user: string, password: string, source: string): string
}

function registerMachineApiKeyFailedMintProof(proof: MachineApiKeyProof): void {
  test('a failed machine credential create preserves the existing key', async () => {
    const existing = await mintCredential(proof, proof.token())
    await expect(
      mintMachineCredential(
        proof.authUrl(),
        proof.spaceId(),
        proof.machineKeyId,
        recordRequestHeaders({ bearerToken: proof.token() }),
        async () => {
          throw new Error('injected createApiKey failure')
        },
      ),
    ).rejects.toThrow('injected createApiKey failure')
    expect(
      (
        await proofRequest(`${proof.apiUrl()}/v1/whoami`, {
          headers: recordRequestHeaders({ apiKey: existing.key }),
        })
      ).status,
    ).toBe(200)
  })
}

const proofRequest = (url: string, init: RequestInit = {}) =>
  tracedRecordFetch(url, init, hostedApiFetch)

async function mintCredential(proof: MachineApiKeyProof, token: string, spaceId = proof.spaceId()) {
  const response = await proofRequest(`${proof.apiUrl()}/v1/config/machine-credentials`, {
    method: 'POST',
    headers: recordRequestHeaders({
      bearerToken: token,
      headers: { 'content-type': 'application/json' },
    }),
    body: JSON.stringify({ machineId: proof.machineKeyId, spaceId }),
  })
  expect(response.status).toBe(201)
  return (await response.json()) as { id: string; key: string }
}

async function prepareOtherMember(proof: MachineApiKeyProof): Promise<void> {
  proof.succeeds(
    'postgres',
    'postgres',
    `INSERT INTO membership (id,space_id,user_id,role,permission,created_at)
     VALUES ('${newRecordId()}','${proof.spaceId()}','${proof.otherUserId()}','member','write',now())
     ON CONFLICT (space_id,user_id) DO NOTHING;`,
  )
  await setActiveRecordSpaceForSession(
    proof.actorUrl(),
    recordRequestHeaders({ bearerToken: proof.otherToken() }),
    proof.spaceId(),
  )
}

async function removeOtherMember(proof: MachineApiKeyProof): Promise<void> {
  await setActiveRecordSpaceForSession(
    proof.actorUrl(),
    recordRequestHeaders({ bearerToken: proof.otherToken() }),
    proof.otherSpaceId(),
  )
  proof.succeeds(
    'postgres',
    'postgres',
    `DELETE FROM membership WHERE space_id='${proof.spaceId()}'::uuid AND user_id='${proof.otherUserId()}'::uuid;`,
  )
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
    await prepareOtherMember(proof)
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
      await removeOtherMember(proof)
    }
  })
}

function registerMachineApiKeyNamedSpaceProof(proof: MachineApiKeyProof): void {
  test('machine credential list and delete use the space named by the request', async () => {
    proof.succeeds(
      'postgres',
      'postgres',
      `INSERT INTO membership (id,space_id,user_id,role,permission,created_at)
       VALUES ('${newRecordId()}','${proof.otherSpaceId()}','${proof.userId()}','member','write',now())
       ON CONFLICT (space_id,user_id) DO NOTHING;`,
    )
    const first = await mintCredential(proof, proof.token(), proof.spaceId())
    const second = await mintCredential(proof, proof.token(), proof.otherSpaceId())
    const credentialIds = async (spaceId: string) => {
      const response = await proofRequest(`${proof.apiUrl()}/v1/config/machine-credentials`, {
        headers: recordRequestHeaders({
          bearerToken: proof.token(),
          destinationSpaceId: spaceId,
        }),
      })
      expect(response.status).toBe(200)
      const body = (await response.json()) as { credentials: Array<{ id: string }> }
      return body.credentials.map((credential) => credential.id)
    }
    try {
      expect(await credentialIds(proof.spaceId())).toEqual([first.id])
      expect(await credentialIds(proof.otherSpaceId())).toEqual([second.id])

      const deleted = await proofRequest(
        `${proof.apiUrl()}/v1/config/machine-credentials/${encodeURIComponent(proof.machineKeyId)}`,
        {
          method: 'DELETE',
          headers: recordRequestHeaders({
            bearerToken: proof.token(),
            destinationSpaceId: proof.otherSpaceId(),
          }),
        },
      )
      expect([deleted.status, await deleted.json()]).toEqual([200, { deleted: true }])
      expect(
        (
          await proofRequest(`${proof.apiUrl()}/v1/whoami`, {
            headers: recordRequestHeaders({ apiKey: first.key }),
          })
        ).status,
      ).toBe(200)
      expect(
        (
          await proofRequest(`${proof.apiUrl()}/v1/whoami`, {
            headers: recordRequestHeaders({ apiKey: second.key }),
          })
        ).status,
      ).toBe(401)
    } finally {
      await proofRequest(
        `${proof.apiUrl()}/v1/config/machine-credentials/${encodeURIComponent(proof.machineKeyId)}`,
        {
          method: 'DELETE',
          headers: recordRequestHeaders({
            bearerToken: proof.token(),
            destinationSpaceId: proof.spaceId(),
          }),
        },
      )
      proof.succeeds(
        'postgres',
        'postgres',
        `DELETE FROM membership WHERE space_id='${proof.otherSpaceId()}'::uuid AND user_id='${proof.userId()}'::uuid;`,
      )
    }
  })
}

function registerMachineApiKeyReplacementProof(proof: MachineApiKeyProof): void {
  test('another member re-minting a machine credential leaves exactly one key owned by them', async () => {
    await prepareOtherMember(proof)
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
          `SELECT count(*)::text || '|' || min(reference_id::text) FROM apikey WHERE name='${machineCredentialName(proof.machineKeyId)}' AND metadata::jsonb->>'spaceId'='${proof.spaceId()}'`,
        ),
      ).toBe(`1|${proof.otherUserId()}`)
      expect(replacement.key).toBeString()
    } finally {
      await proofRequest(
        `${proof.apiUrl()}/v1/config/machine-credentials/${encodeURIComponent(proof.machineKeyId)}`,
        { method: 'DELETE', headers: recordRequestHeaders({ bearerToken: proof.otherToken() }) },
      )
      await removeOtherMember(proof)
    }
  })
}

function registerMachineApiKeyForeignSpaceMintProof(proof: MachineApiKeyProof): void {
  test("minting for a body space outside the caller's memberships is refused and preserves its key", async () => {
    await setActiveRecordSpaceForSession(
      proof.actorUrl(),
      recordRequestHeaders({ bearerToken: proof.otherToken() }),
      proof.otherSpaceId(),
    )
    const existing = await mintCredential(proof, proof.otherToken(), proof.otherSpaceId())
    try {
      const refused = await proofRequest(`${proof.apiUrl()}/v1/config/machine-credentials`, {
        method: 'POST',
        headers: recordRequestHeaders({
          bearerToken: proof.token(),
          headers: { 'content-type': 'application/json' },
        }),
        body: JSON.stringify({ machineId: proof.machineKeyId, spaceId: proof.otherSpaceId() }),
      })
      expect(refused.status).toBe(403)
      expect(await refused.json()).toMatchObject({
        error: `signed-in user is not a member of record space ${proof.otherSpaceId()}`,
        remedy: expect.any(String),
      })
      expect(
        proof.succeeds(
          RECORD_AUTH_ROLE,
          'auth-password',
          `SELECT id::text FROM apikey WHERE name='${machineCredentialName(proof.machineKeyId)}' AND metadata::jsonb->>'spaceId'='${proof.otherSpaceId()}'`,
        ),
      ).toBe(existing.id)
      expect(
        (
          await proofRequest(`${proof.apiUrl()}/v1/whoami`, {
            headers: recordRequestHeaders({ apiKey: existing.key }),
          })
        ).status,
      ).toBe(200)
    } finally {
      await proofRequest(
        `${proof.apiUrl()}/v1/config/machine-credentials/${encodeURIComponent(proof.machineKeyId)}`,
        { method: 'DELETE', headers: recordRequestHeaders({ bearerToken: proof.otherToken() }) },
      )
    }
  })
}

function registerMachineApiKeyMemberNonActiveMintProof(proof: MachineApiKeyProof): void {
  test('a member mints for a space that is not their active space and the key binds to it', async () => {
    await prepareOtherMember(proof)
    try {
      await setActiveRecordSpaceForSession(
        proof.actorUrl(),
        recordRequestHeaders({ bearerToken: proof.otherToken() }),
        proof.otherSpaceId(),
      )
      const minted = await mintCredential(proof, proof.otherToken(), proof.spaceId())
      expect(
        proof.succeeds(
          RECORD_AUTH_ROLE,
          'auth-password',
          `SELECT count(*)::text FROM apikey WHERE id='${minted.id}'::uuid AND metadata::jsonb->>'spaceId'='${proof.spaceId()}'`,
        ),
      ).toBe('1')
    } finally {
      await proofRequest(
        `${proof.apiUrl()}/v1/config/machine-credentials/${encodeURIComponent(proof.machineKeyId)}`,
        { method: 'DELETE', headers: recordRequestHeaders({ bearerToken: proof.otherToken() }) },
      )
      await removeOtherMember(proof)
    }
  })
}

export function registerMachineApiKeyRlsProof(proof: MachineApiKeyProof): void {
  registerMachineApiKeyVerificationProof(proof)
  registerMachineApiKeyFailedMintProof(proof)
  registerMachineApiKeyDeletionProof(proof)
  registerMachineApiKeyNamedSpaceProof(proof)
  registerMachineApiKeyReplacementProof(proof)
  registerMachineApiKeyForeignSpaceMintProof(proof)
  registerMachineApiKeyMemberNonActiveMintProof(proof)
}
