import { describe, expect, mock, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { RECORD_WRITE_SPACE_REMEDY } from '../../../shared/record-remedies.ts'
import { proveCredentialRouteProjectAddressing } from '../../test/fixtures/credential-route-proof.ts'
import { idleRecordApiDeps, idleSubjectDeps } from '../../test/fixtures/record-api.ts'
import { recordApiTestApp } from '../../test/fixtures/record-api-app.ts'
import type { OwnedSettings } from '../settings/settings.ts'
import { editSettingsPermission } from '../settings/settings-permission.ts'
import { SNAPSHOT_MAX_BYTES } from './record-api.ts'
import { identity } from './record-api-identity.fixture.ts'
import type { RecordIdentity } from './record-auth.ts'
import { ConfigServiceError } from './record-config-error.ts'
import type { RecordDoc } from './record-doc-mapping.ts'
import { RecordDocError } from './record-docs.ts'
import {
  applyRecordSettingsPermission,
  type RecordSettingsPermissionInput,
} from './record-settings.ts'

const notImplemented = () => Promise.reject(new Error('not implemented'))

const appWith = (session: RecordIdentity | null, overrides: Record<string, unknown> = {}) =>
  recordApiTestApp(session, { ...idleSubjectDeps(), ...idleRecordApiDeps() }, overrides)

const id = '01990000-0000-7000-8000-000000000001'
const machineKeyId = 'AAAAAAAAAAAAAAAAAAAAAA'
const settingsDoc = (body: string, latestRevisionId: string | null = null): RecordDoc => ({
  id,
  spaceId: 'space-a',
  spaceName: 'Space A',
  scope: 'settings',
  subject: null,
  owner: 'user-a',
  slug: 'settings',
  title: 'settings',
  body,
  delivery: 'demand',
  audiences: ['technical'],
  parentId: null,
  position: 0,
  projectName: null,
  latestRevisionId,
  createdAt: '2026-09-28T12:00:00.000Z',
  updatedAt: '2026-09-28T12:00:00.000Z',
  deletedAt: null,
})
describe('record API', () => {
  test('machine credential routes mint only from a session and list or delete for either identity', async () => {
    const credential = {
      id: 'credential-a',
      name: `machine:${machineKeyId}`,
      machineId: machineKeyId,
      start: 'abc123',
      createdAt: '2026-12-01T00:00:00.000Z',
      lastRequest: null,
    }
    const mint = mock(async () => ({ ...credential, key: 'plaintext-once' }))
    const remove = mock(async () => true)
    const app = appWith(identity, {
      mintMachineCredential: mint,
      listMachineCredentials: async () => [credential],
      deleteMachineCredential: remove,
    })
    const minted = await app.request('/v1/config/machine-credentials', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ machineId: machineKeyId, spaceId: id }),
    })
    expect([minted.status, await minted.json()]).toEqual([
      201,
      { ...credential, key: 'plaintext-once' },
    ])
    expect(
      (await (await app.request('/v1/config/machine-credentials')).json()).credentials,
    ).toEqual([credential])
    expect(
      await (
        await app.request(`/v1/config/machine-credentials/${machineKeyId}`, { method: 'DELETE' })
      ).json(),
    ).toEqual({ deleted: true })
    const invalidDelete = await app.request(`/v1/config/machine-credentials/${id}`, {
      method: 'DELETE',
    })
    expect([invalidDelete.status, await invalidDelete.json()]).toEqual([
      400,
      { error: 'invalid machine key id' },
    ])
    expect(remove).toHaveBeenCalledTimes(1)

    const machineApp = appWith(
      { ...identity, machine: `machine:${machineKeyId}` },
      { mintMachineCredential: mint },
    )
    expect(
      (
        await machineApp.request('/v1/config/machine-credentials', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ machineId: machineKeyId, spaceId: id }),
        })
      ).status,
    ).toBe(403)
    expect(mint).toHaveBeenCalledTimes(1)
  })

  test('machine credential mint rejects a UUID machine id at the edge', async () => {
    const mint = mock(async () => {
      throw new Error('must not mint')
    })
    const response = await appWith(identity, { mintMachineCredential: mint }).request(
      '/v1/config/machine-credentials',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ machineId: id, spaceId: id }),
      },
    )

    expect([response.status, await response.json()]).toEqual([
      400,
      { error: 'invalid machine key body' },
    ])
    expect(mint).not.toHaveBeenCalled()
  })

  test('serves reconciled workflow import only on the v2 route', async () => {
    const imported = mock(async () => ({
      inserted: 0,
      alreadyPresent: 0,
      skipped: [],
      outcomes: [],
    }))
    const app = appWith(identity, { importWorkflowCatalogue: imported })
    const body = JSON.stringify({
      dryRun: false,
      step_catalogue: [],
      step_catalogue_version: [],
      step_catalogue_event: [],
      workflow: [],
      workflow_version: [],
      workflow_event: [],
    })
    expect(
      (
        await app.request('/v1/workflow-catalogue/import/v2', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-record-space': 'space-a' },
          body,
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await app.request('/v1/workflow-catalogue/import', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-record-space': 'space-a' },
          body,
        })
      ).status,
    ).toBe(404)
    expect(imported).toHaveBeenCalledTimes(1)
  })

  test('the revisions route forwards its audience to the record service', async () => {
    const listDocRevisions = mock(async () => [])
    const app = appWith(identity, { listDocRevisions })
    expect((await app.request(`/v1/docs/${id}/revisions?audience=internal`)).status).toBe(200)
    expect(listDocRevisions).toHaveBeenCalledWith(
      expect.objectContaining({ id, audience: 'internal' }),
    )
  })

  test('pages reviews past the first page with the hosted review id', async () => {
    const firstId = '01990000-0000-7000-8000-000000000011'
    const secondId = '01990000-0000-7000-8000-000000000012'
    const first = { id: firstId, recordedAt: '2026-10-19T12:00:00.000Z' }
    const second = { id: secondId, recordedAt: '2026-10-19T11:00:00.000Z' }
    const readReviews = mock(async (input: { before: { at: string; id: string } | null }) =>
      input.before ? [second] : [first, second],
    )
    const app = appWith(identity, { readReviews })

    const firstResponse = await app.request('/v1/reviews?limit=1')
    expect(firstResponse.status).toBe(200)
    const firstPage = (await firstResponse.json()) as {
      items: Array<{ id: string }>
      nextCursor: string
    }
    expect(firstPage.items).toEqual([first])

    const secondResponse = await app.request(
      `/v1/reviews?limit=1&before=${encodeURIComponent(firstPage.nextCursor)}`,
    )
    expect(secondResponse.status).toBe(200)
    expect(await secondResponse.json()).toEqual({ items: [second], nextCursor: null })
    expect(readReviews).toHaveBeenLastCalledWith(
      expect.objectContaining({ before: { at: first.recordedAt, id: firstId } }),
    )
  })

  test('a document destination binds its space while a headerless write is refused', async () => {
    const calls: Array<{ spaceId: string; spaceIds: string[] }> = []
    const session = {
      ...identity,
      memberships: [
        ...identity.memberships,
        {
          space_id: 'space-b',
          name: 'Space B',
          slug: 'team-b',
          role: 'member',
          permission: 'write',
        },
      ],
    }
    const app = appWith(session, {
      upsertDoc: async (input: { spaceId: string; spaceIds: string[] }) => {
        calls.push({ spaceId: input.spaceId, spaceIds: input.spaceIds })
        return { id, revisionId: id }
      },
      readDoc: async (input: { spaceIds: string[] }) =>
        input.spaceIds.includes('space-a') ? { id, title: 'Space A doc' } : null,
      listDocRevisions: async (input: { spaceIds: string[] }) =>
        input.spaceIds.includes('space-a') ? [{ id, docId: id }] : null,
    })
    const body = JSON.stringify({
      scope: 'project',
      subject: 'known',
      slug: 'guide',
      title: 'Guide',
      body: 'Body',
      delivery: 'demand',
      audiences: ['technical'],
      position: 0,
      reason: 'test',
      author: 'tester',
    })
    expect(
      (
        await app.request('/v1/docs', {
          method: 'PUT',
          headers: { 'content-type': 'application/json', 'x-record-space': 'team-b' },
          body,
        })
      ).status,
    ).toBe(200)
    expect(calls[0]).toEqual({ spaceId: 'space-b', spaceIds: ['space-b'] })
    for (const path of [`/v1/docs/${id}`, `/v1/docs/${id}/revisions`]) {
      expect((await app.request(path, { headers: { 'x-record-space': 'team-b' } })).status).toBe(
        404,
      )
      expect((await app.request(path)).status).toBe(200)
    }
    const refused = await app.request('/v1/docs', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body,
    })
    expect(refused.status).toBe(409)
    expect(await refused.json()).toEqual({
      error: 'write request names no destination space',
      remedy: 'send the destination space in the x-record-space header, then retry',
    })
    expect(calls).toHaveLength(1)
  })

  test('a non-member project destination returns 403 before the service', async () => {
    let calls = 0
    const app = appWith(identity, {
      upsertProject: async () => {
        calls += 1
        return { name: 'known' }
      },
    })
    const response = await app.request('/v1/projects', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-record-space': 'outside' },
      body: JSON.stringify({
        name: 'known',
        path: '/repo/known',
        stack: null,
        canon: false,
        settings: {},
        retiredAt: null,
      }),
    })
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({
      error: 'signed-in user is not a member of record space outside',
    })
    expect(calls).toBe(0)
  })

  test('registers public docs outside session middleware and signed search inside it', async () => {
    const app = appWith(null)
    const publicResponse = await app.request('/public/v1/docs', {
      headers: { 'Fly-Client-IP': '192.0.2.10' },
    })
    expect(publicResponse.status).toBe(200)
    expect(await publicResponse.json()).toEqual({ items: [] })
    expect(publicResponse.headers.get('cache-control')).toBe('public, max-age=60')

    const signedResponse = await app.request('/v1/docs/search?q=guide')
    expect(signedResponse.status).toBe(401)
    expect(await signedResponse.json()).toMatchObject({ error: 'record authentication required' })
  })

  test('only caches a found public doc', async () => {
    const doc = {
      id,
      slug: 'public-guide',
      title: 'Public guide',
      body: 'Public body',
      parentId: null,
      position: 0,
      updatedAt: '2026-10-06T18:00:00.000Z',
      scope: 'global',
      subject: null,
    }
    const app = appWith(null, { readPublicDoc: async () => doc })
    const found = await app.request(`/public/v1/docs/${id}`, {
      headers: { 'Fly-Client-IP': '192.0.2.11' },
    })
    expect(found.status).toBe(200)
    expect(found.headers.get('cache-control')).toBe('public, max-age=60')

    const missing = await appWith(null).request(`/public/v1/docs/${id}`, {
      headers: { 'Fly-Client-IP': '192.0.2.12' },
    })
    expect(missing.status).toBe(404)
    expect(missing.headers.get('cache-control')).toBe('no-store')

    const invalid = await app.request('/public/v1/docs/not-a-uuid', {
      headers: { 'Fly-Client-IP': '192.0.2.13' },
    })
    expect(invalid.status).toBe(400)
    expect(invalid.headers.get('cache-control')).toBe('no-store')
  })

  test('applies permission adds and removes, refuses stale revisions, and binds user targets', async () => {
    let revision = '01990000-0000-7000-8000-000000000010'
    let settings: OwnedSettings = { permissions: {}, hooks: {}, envKeys: [] }
    const owners: string[] = []
    const app = appWith(identity, {
      applySettingsPermission: async (input: RecordSettingsPermissionInput) => {
        owners.push(input.userId)
        if (input.expectedRevision !== revision) {
          throw new RecordDocError(
            `refusing stale document update: expected revision ${input.expectedRevision}, current revision ${revision}`,
            409,
          )
        }
        const edit = editSettingsPermission(settings, input)
        settings = edit.settings
        revision =
          revision === '01990000-0000-7000-8000-000000000010'
            ? '01990000-0000-7000-8000-000000000011'
            : '01990000-0000-7000-8000-000000000012'
        return { revision, permissions: edit.permissions }
      },
    })
    const edit = (body: Record<string, unknown>) =>
      app.request('/v1/settings/permission', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-record-space': 'space-a' },
        body: JSON.stringify(body),
      })
    const base = {
      target: { kind: 'user' },
      list: 'allow',
      rule: 'Bash(orch *)',
      reason: 'test edit',
    }
    const added = await edit({
      ...base,
      operation: 'add',
      expectedRevision: '01990000-0000-7000-8000-000000000010',
    })
    expect(added.status).toBe(200)
    expect(await added.json()).toMatchObject({ permissions: { allow: ['Bash(orch *)'] } })
    const stale = await edit({
      ...base,
      operation: 'remove',
      expectedRevision: '01990000-0000-7000-8000-000000000010',
    })
    expect(stale.status).toBe(409)
    expect(await stale.json()).toMatchObject({ error: expect.stringContaining('current revision') })
    const removed = await edit({
      ...base,
      operation: 'remove',
      expectedRevision: '01990000-0000-7000-8000-000000000011',
    })
    expect(removed.status).toBe(200)
    expect(await removed.json()).toMatchObject({ permissions: { allow: [] } })
    expect(owners).toEqual(['user-a', 'user-a', 'user-a'])

    const otherUser = await edit({
      ...base,
      target: { kind: 'user', userId: 'user-b' },
      operation: 'add',
      expectedRevision: revision,
    })
    expect(otherUser.status).toBe(400)
    expect(owners).toHaveLength(3)
  })

  test('refuses a permission write when the revision changes between read and locked write', async () => {
    const expectedRevision = '01990000-0000-7000-8000-000000000020'
    const racedRevision = '01990000-0000-7000-8000-000000000021'
    let currentRevision = expectedRevision
    const app = appWith(identity, {
      applySettingsPermission: (input: RecordSettingsPermissionInput) =>
        applyRecordSettingsPermission(input, {
          listDocs: async () => [
            settingsDoc(
              JSON.stringify({ permissions: {}, hooks: {}, envKeys: [] }),
              expectedRevision,
            ),
          ],
          listRevisions: async () => {
            const readRevision = currentRevision
            currentRevision = racedRevision
            return [
              {
                id: readRevision,
                docId: id,
                scope: 'settings',
                subject: null,
                owner: 'user-a',
                slug: 'settings',
                op: 'set',
                title: 'settings',
                body: '{}',
                withheldForAudience: false,
                delivery: 'demand',
                audiences: ['technical'],
                parentId: null,
                position: 0,
                reason: 'fixture',
                author: 'fixture',
                authorName: null,
                sessionId: null,
                at: '2026-09-28T12:00:00.000Z',
              },
            ]
          },
          upsertDoc: async (write) => {
            if (write.expectedRevision !== currentRevision) {
              throw new RecordDocError(
                `refusing stale document update: expected revision ${write.expectedRevision}, current revision ${currentRevision}`,
                409,
              )
            }
            return { id, revisionId: racedRevision }
          },
        }),
    })
    const response = await app.request('/v1/settings/permission', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-record-space': 'space-a' },
      body: JSON.stringify({
        target: { kind: 'user' },
        list: 'allow',
        rule: 'Bash(orch *)',
        operation: 'add',
        reason: 'race test',
        expectedRevision,
      }),
    })
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({
      error: expect.stringContaining(`current revision ${racedRevision}`),
    })
  })

  test('binds user canon imports to the authenticated owner and ignores bootstrap authority', async () => {
    const calls: Record<string, unknown>[] = []
    const app = appWith(identity, {
      importCanon: async (input: Record<string, unknown>) => {
        calls.push(input)
        return { rows: [], deletions: [], findings: [], bootstrap: false }
      },
    })
    const response = await app.request('/v1/docs/canon/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-record-space': 'space-a' },
      body: JSON.stringify({
        address: { kind: 'user' },
        rows: [{ slug: 'AGENTS.md', title: 'AGENTS.md', body: 'Rule.' }],
        expectedRevisions: {},
        reason: 'test',
        author: 'tester',
        bootstrap: true,
        owner: 'caller-controlled',
      }),
    })
    expect(response.status).toBe(200)
    expect(calls).toEqual([
      expect.objectContaining({ userId: 'user-a', spaceId: 'space-a', reason: 'test' }),
    ])
    expect(calls[0]).not.toHaveProperty('bootstrap')
    expect(calls[0]).not.toHaveProperty('owner')
  })

  test('does not accept client bootstrap authority for project canon', async () => {
    const calls: Record<string, unknown>[] = []
    const app = appWith(identity, {
      importCanon: async (input: Record<string, unknown>) => {
        calls.push(input)
        return { rows: [], deletions: [], findings: [], bootstrap: false }
      },
    })
    const response = await app.request('/v1/docs/canon/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-record-space': 'space-a' },
      body: JSON.stringify({
        address: {
          kind: 'project',
          subject: 'alpha',
          projectId: '01990000-0000-7000-8000-000000000001',
        },
        rows: [{ slug: 'AGENTS.md', title: 'AGENTS.md', body: 'Rule.' }],
        expectedRevisions: {},
        reason: 'test',
        author: 'tester',
        bootstrap: true,
      }),
    })
    expect(response.status).toBe(200)
    expect(calls).toEqual([
      expect.objectContaining({
        address: {
          kind: 'project',
          subject: 'alpha',
          projectId: '01990000-0000-7000-8000-000000000001',
        },
      }),
    ])
    expect(calls[0]).not.toHaveProperty('bootstrap')
  })

  test('requires an unvoid note and passes the authenticated tenant to the service', async () => {
    const calls: Array<{ id: string; note: string; userId: string; spaceId: string }> = []
    const app = appWith(identity, {
      unvoidRun: async (input: { id: string; note: string; userId: string; spaceId: string }) => {
        calls.push(input)
      },
    })
    const missing = await app.request(`/v1/runs/${id}/unvoid`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-record-space': 'space-a' },
      body: JSON.stringify({}),
    })
    expect(missing.status).toBe(400)
    expect(await missing.json()).toEqual({ error: 'invalid unvoid: note is required' })
    const response = await app.request(`/v1/runs/${id}/unvoid`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-record-space': 'space-a' },
      body: JSON.stringify({ note: 'mistaken void' }),
    })
    expect(response.status).toBe(200)
    expect(calls).toEqual([
      expect.objectContaining({ id, note: 'mistaken void', userId: 'user-a', spaceId: 'space-a' }),
    ])
  })

  test('records the authenticated user id and ignores a caller scorer label', async () => {
    const scorers: string[] = []
    const app = appWith(identity, {
      upsertScore: async (input: { scoredBy: string }) => {
        scorers.push(input.scoredBy)
      },
    })
    const score = async (scoredBy?: string) =>
      app.request(`/v1/runs/${id}/score`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'x-record-space': 'space-a' },
        body: JSON.stringify({
          delivery: 'none',
          quality: null,
          fidelity: null,
          note: null,
          scoredAt: '2026-09-22T12:00:00.000Z',
          ...(scoredBy ? { scoredBy } : {}),
        }),
      })
    expect((await score()).status).toBe(200)
    expect((await score('caller-controlled')).status).toBe(200)
    expect(scorers).toEqual(['user-a', 'user-a'])
  })

  test('refuses unauthenticated v1 requests with a sign-in remedy', async () => {
    const response = await appWith(null).request('/v1/whoami')
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({
      error: 'record authentication required',
      remedy: `record session is missing or expired; run \`${PLATFORM_SLUG} record sign-in --email <email>\``,
    })
  })

  test('reports a session without an active space while scoped routes refuse it', async () => {
    const response = await appWith({ ...identity, activeSpaceId: null }).request('/v1/whoami')
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ...identity, activeSpaceId: null })

    const scoped = await appWith({ ...identity, activeSpaceId: null }).request('/v1/projects')
    expect(scoped.status).toBe(409)
    expect(await scoped.json()).toEqual({
      error: 'record session has no active space',
      remedy: `run \`${PLATFORM_SLUG} record space switch <slug>\` to select an active space`,
    })
  })

  test('returns the CLI whoami shape', async () => {
    const response = await appWith(identity).request('/v1/whoami')
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(identity)
  })

  test('personal reads bind current memberships while a space read stays single-space', async () => {
    const seen: string[][] = []
    const personal = {
      ...identity,
      memberships: [
        ...identity.memberships,
        { space_id: 'space-b', name: 'Space B', slug: 'space-b' },
      ],
    }
    const app = (session: RecordIdentity) =>
      appWith(session, {
        readProjects: async (input: { spaceIds: string[] }) => {
          seen.push(input.spaceIds)
          return []
        },
      })
    expect((await app(personal).request('/v1/projects')).status).toBe(200)
    expect(
      (
        await app({
          ...personal,
          memberships: identity.memberships,
        }).request('/v1/projects')
      ).status,
    ).toBe(200)
    expect(
      (await app({ ...personal, activeSpaceId: 'space-b' }).request('/v1/projects')).status,
    ).toBe(200)
    expect(seen).toEqual([['space-a', 'space-b'], ['space-a'], ['space-b']])
  })

  test('doc lists opt into readable spaces while the default stays active-space scoped', async () => {
    const seen: Array<{
      spaceId: string
      spaceIds: string[]
      acrossReadableSpaces: boolean
      slug?: string
      owner?: string | null
      delivery?: 'inject' | 'demand'
    }> = []
    const personal = {
      ...identity,
      memberships: [
        ...identity.memberships,
        { space_id: 'space-b', name: 'Space B', slug: 'space-b' },
      ],
    }
    const app = appWith(personal, {
      listDocs: async (input: {
        spaceId: string
        spaceIds: string[]
        acrossReadableSpaces: boolean
      }) => {
        seen.push(input)
        return []
      },
    })

    expect((await app.request('/v1/docs?slug=guide&owner=&delivery=inject')).status).toBe(200)
    const invalidOwner = await app.request('/v1/docs?owner=not-a-uuid')
    expect(invalidOwner.status).toBe(400)
    expect(await invalidOwner.json()).toEqual({ error: 'invalid doc list query' })
    expect((await app.request('/v1/docs?owner=not-a-uuid')).status).toBe(400)
    expect((await app.request('/v1/docs?acrossReadableSpaces=true')).status).toBe(200)
    const destinationCrossSpace = await app.request('/v1/docs?acrossReadableSpaces=true', {
      headers: { 'x-record-space': 'space-a' },
    })
    expect(destinationCrossSpace.status).toBe(400)
    expect(await destinationCrossSpace.json()).toEqual({
      error: 'cross-space read includes a destination',
      remedy: 'send the cross-space read without a destination',
    })
    expect(seen).toEqual([
      expect.objectContaining({
        spaceId: 'space-a',
        spaceIds: ['space-a', 'space-b'],
        acrossReadableSpaces: false,
        slug: 'guide',
        owner: null,
        delivery: 'inject',
      }),
      expect.objectContaining({
        spaceId: 'space-a',
        spaceIds: ['space-a', 'space-b'],
        acrossReadableSpaces: true,
      }),
    ])
  })

  test('sets only a member space and refuses a non-member space', async () => {
    let selected = ''
    const member = appWith(identity, {
      setActiveSpace: async (_headers: Headers, spaceId: string) => {
        selected = spaceId
      },
    })
    const response = await member.request('/v1/active-space', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ spaceId: id }),
    })
    expect(response.status).toBe(200)
    expect(selected).toBe(id)

    const outsider = appWith(identity, {
      setActiveSpace: async () => {
        throw new Error(`record user is not a member of space ${id}`)
      },
    })
    const refused = await outsider.request('/v1/active-space', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ spaceId: id }),
    })
    expect(refused.status).toBe(403)
  })

  test('switches away from a read-only active space while tenant writes stay refused', async () => {
    let selected = ''
    const readOnlyIdentity = {
      ...identity,
      memberships: identity.memberships.map((membership) => ({
        ...membership,
        permission: 'read' as const,
      })),
    }
    const app = appWith(readOnlyIdentity, {
      setActiveSpace: async (_headers: Headers, spaceId: string) => {
        selected = spaceId
      },
    })
    const switched = await app.request('/v1/active-space', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ spaceId: id }),
    })
    expect(switched.status).toBe(200)
    expect(selected).toBe(id)

    const tenantWrite = await app.request('/v1/projects', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    expect(tenantWrite.status).toBe(409)
    expect(await tenantWrite.json()).toEqual({
      error: 'write request names no destination space',
      remedy: RECORD_WRITE_SPACE_REMEDY,
    })
  })

  test('passes auth routes to Better Auth and reports shipped migrations', async () => {
    const app = appWith(identity)
    expect(await (await app.request('/api/auth/session')).json()).toEqual({ handled: true })
    expect(await (await app.request('/health')).json()).toEqual({ ok: true, migrations: 14 })
  })

  test('reports a valid commit without requiring a session', async () => {
    const commit = '0123456789abcdef0123456789abcdef01234567'
    const response = await appWith(null, { readCommit: () => commit }).request('/version')
    expect([response.status, await response.json()]).toEqual([200, { commit }])
  })

  test('reports an unknown commit without requiring a session', async () => {
    const response = await appWith(null, { readCommit: () => undefined }).request('/version')
    expect([response.status, await response.json()]).toEqual([
      503,
      { commit: null, error: 'the commit this app was built from is unknown' },
    ])
  })

  test('an over-limit reset request returns the same status and body as the first request', async () => {
    let requests = 0
    const app = appWith(identity, {
      auth: {
        handler: () => {
          requests++
          return requests === 1
            ? Response.json({
                status: true,
                message: 'If this email exists in our system, check your email for the reset link',
              })
            : Response.json(
                { message: 'Too many requests. Please try again later.' },
                { status: 429 },
              )
        },
      },
    })
    const first = await app.request('/api/auth/request-password-reset', { method: 'POST' })
    const limited = await app.request('/api/auth/request-password-reset', { method: 'POST' })
    expect(limited.status).toBe(first.status)
    expect(await limited.json()).toEqual(await first.json())
  })
})

describe('record config API', () => {
  test('secret GET and DELETE address project-bound rows by projectId', async () => {
    await proveCredentialRouteProjectAddressing((overrides) => appWith(identity, overrides), id)
  })

  test('secret listing is metadata-only and secret reads encode opaque envelopes', async () => {
    const metadata = {
      key: 'token',
      environment: 'default',
      scope: 'user' as const,
      dekId: id,
      rowVersion: 1,
      updatedAt: '2026-09-18T12:00:00.000Z',
    }
    const app = appWith(identity, {
      listConfigSecrets: async () => [metadata],
      getConfigSecret: async () => ({ ...metadata, envelope: Uint8Array.of(251, 255) }),
    })
    const listed = await (await app.request('/v1/config/secrets?environment=default')).json()
    expect(listed).toEqual({ items: [metadata] })
    expect(JSON.stringify(listed)).not.toContain('-_8')

    const read = await (
      await app.request('/v1/config/secrets/token?environment=default&scope=user')
    ).json()
    expect(read).toEqual({ ...metadata, envelope: '-_8' })
  })

  test('config bodies use 422 and never echo rejected ciphertext', async () => {
    const envelope = 'sensitive-envelope='
    const response = await appWith(identity).request('/v1/config/secrets/token', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-record-space': 'space-a' },
      body: JSON.stringify({
        environment: 'default',
        scope: 'user',
        dekId: id,
        envelope,
        expectedRowVersion: null,
      }),
    })
    expect(response.status).toBe(422)
    expect(JSON.stringify(await response.json())).not.toContain(envelope)
  })

  test('current data key validates its recipient and maps read failures', async () => {
    const response = await appWith(identity).request('/v1/config/data-keys/current')
    expect(response.status).toBe(422)
    const path = '/v1/config/data-keys/current?recipientKeyId=AAAAAAAAAAAAAAAAAAAAAA'
    const refused = await appWith(identity, {
      currentDataKey: async () => Promise.reject(new ConfigServiceError('restore access', 422)),
    }).request(path)
    expect([refused.status, await refused.json()]).toEqual([422, { error: 'restore access' }])
    const failed = await appWith(identity, { currentDataKey: notImplemented }).request(path)
    expect(failed.status).toBe(500)
  })

  test('data key creation accepts a validated client id and passes it through', async () => {
    let received: Record<string, unknown> | undefined
    const response = await appWith(identity, {
      createDataKey: async (input: Record<string, unknown>) => {
        received = input
        return { id, version: 1 }
      },
    }).request('/v1/config/data-keys', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-record-space': 'space-a' },
      body: JSON.stringify({ dekId: id, version: 1, wraps: [] }),
    })
    expect(response.status).toBe(200)
    expect(received).toMatchObject({ dekId: id, version: 1, spaceId: 'space-a' })
  })

  test('data key by id filters wraps through the named recipient', async () => {
    let received: Record<string, unknown> | undefined
    const response = await appWith(identity, {
      getDataKey: async (input: Record<string, unknown>) => {
        received = input
        return { id, version: 1, createdAt: '2026-09-18T12:00:00.000Z', retiredAt: null, wraps: [] }
      },
    }).request(`/v1/config/data-keys/${id}?recipientKeyId=AAAAAAAAAAAAAAAAAAAAAA`)
    expect(response.status).toBe(200)
    expect(received).toMatchObject({ dekId: id, recipientKeyId: 'AAAAAAAAAAAAAAAAAAAAAA' })
  })
})

describe('record API presentation routes', () => {
  test('validates snapshot kinds and refuses payloads over the byte cap', async () => {
    const invalid = await appWith(identity).request('/v1/snapshots/nope', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-record-space': 'space-a' },
      body: JSON.stringify({ machineId: id, payload: {} }),
    })
    expect(invalid.status).toBe(400)
    expect(await invalid.json()).toEqual({ error: 'invalid snapshot kind' })

    const oversized = await appWith(identity).request('/v1/snapshots/state', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-record-space': 'space-a' },
      body: JSON.stringify({ machineId: id, payload: 'x'.repeat(SNAPSHOT_MAX_BYTES) }),
    })
    expect(oversized.status).toBe(413)
    expect(await oversized.json()).toEqual({
      error: `snapshot payload exceeds ${SNAPSHOT_MAX_BYTES} bytes`,
    })
  })

  test('malformed cursors are rejected', async () => {
    const response = await appWith(identity).request('/v1/runs?before=broken')
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'invalid before cursor' })
  })

  test('validates filters and passes exact filter values', async () => {
    let received: Record<string, unknown> = {}
    const app = appWith(identity, {
      readRuns: async (input: Record<string, unknown>) => {
        received = input
        return []
      },
    })
    expect((await app.request('/v1/runs?agent=')).status).toBe(400)
    expect((await app.request('/v1/runs?limit=101')).status).toBe(400)
    expect((await app.request('/v1/runs?project=p&agent=a&job=j&status=ok')).status).toBe(200)
    expect(received).toMatchObject({ project: 'p', agent: 'a', job: 'j', status: 'ok' })
  })

  test('validates run window inputs and passes the accepted query', async () => {
    let received: Record<string, unknown> = {}
    const app = appWith(identity, {
      readRunsWindow: async (input: Record<string, unknown>) => {
        received = input
        return {
          items: [],
          matched: 0,
          offset: input.offset,
          limit: input.limit,
          facets: { agents: [], projects: [] },
          totals: { runs: 0, scored: 0, voided: 0, failed: 0 },
          vendors: [],
          unscored: 0,
          live: [],
        }
      },
    })
    expect((await app.request('/v1/runs/window?hours=12')).status).toBe(400)
    expect((await app.request('/v1/runs/window?hours=24&limit=20')).status).toBe(400)
    expect((await app.request(`/v1/runs/window?hours=24&search=${'x'.repeat(201)}`)).status).toBe(
      400,
    )
    expect(
      (await app.request('/v1/runs/window?hours=168&project=p&agent=a&offset=25&limit=25')).status,
    ).toBe(200)
    expect(received).toMatchObject({
      hours: 168,
      project: 'p',
      agent: 'a',
      search: '',
      offset: 25,
      limit: 25,
    })
  })

  test('returns stable 400 and 404 error shapes', async () => {
    expect(await (await appWith(identity).request('/v1/runs/not-a-uuid')).json()).toEqual({
      error: 'run id must be a uuid',
    })
    const missing = await appWith(identity).request(`/v1/runs/${id}`)
    expect(missing.status).toBe(404)
    expect(await missing.json()).toEqual({ error: 'run not found' })
  })

  test('projects carry the settings needed to adopt the hosted row', async () => {
    const project = {
      id,
      spaceId: 'space-a',
      spaceName: 'Space A',
      name: 'one',
      revision: 1,
      keyPrefixes: ['ONE'],
      stack: null,
      managedContext: true,
      landingBranch: 'main',
      color: null,
      colorDark: null,
      canon: true,
      settings: { keyPrefixes: ['ONE'], trunk: 'main' },
      retiredAt: null,
    }
    const response = await appWith(identity, { readProjects: async () => [project] }).request(
      '/v1/projects',
    )
    const rows = (await response.json()) as Record<string, unknown>[]
    expect(Object.keys(rows[0]!).sort()).toEqual([
      'canon',
      'color',
      'colorDark',
      'id',
      'keyPrefixes',
      'landingBranch',
      'managedContext',
      'name',
      'retiredAt',
      'revision',
      'settings',
      'spaceId',
      'spaceName',
      'stack',
    ])
    expect(rows[0]!.settings).toEqual({ keyPrefixes: ['ONE'], trunk: 'main' })
  })

  test('validates project upsert at the edge and passes the tenant', async () => {
    const calls: Array<{ id?: string; name: string; userId: string; spaceId: string }> = []
    const app = appWith(identity, {
      upsertProject: async (input: {
        id?: string
        name: string
        userId: string
        spaceId: string
      }) => {
        calls.push(input)
        return { id: input.id ?? id, name: input.name }
      },
    })
    const invalid = await app.request('/v1/projects', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-record-space': 'space-a' },
      body: '{}',
    })
    expect(invalid.status).toBe(400)
    expect(await invalid.json()).toEqual({ error: 'invalid project upsert' })
    const response = await app.request('/v1/projects', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-record-space': 'space-a' },
      body: JSON.stringify({
        id,
        name: 'probe',
        path: '/w/probe',
        stack: 'ts',
        canon: true,
        settings: { managedContext: true },
        retiredAt: null,
      }),
    })
    expect(response.status).toBe(200)
    expect(calls).toEqual([
      expect.objectContaining({ id, name: 'probe', userId: 'user-a', spaceId: 'space-a' }),
    ])
  })

  test('returns a hosted project name collision as 409', async () => {
    const { RecordProjectError } = await import('./record-projects.ts')
    const app = appWith(identity, {
      upsertProject: async () => {
        throw new RecordProjectError(
          'cannot rename hosted project "alpha" to "beta": hosted project "beta" already exists',
          409,
        )
      },
    })
    const response = await app.request('/v1/projects', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-record-space': 'space-a' },
      body: JSON.stringify({
        id,
        name: 'beta',
        path: '/w/beta',
        stack: null,
        canon: true,
        settings: {},
        retiredAt: null,
      }),
    })
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      error: 'cannot rename hosted project "alpha" to "beta": hosted project "beta" already exists',
    })
  })

  test('retires a project by id', async () => {
    const calls: string[] = []
    const app = appWith(identity, {
      retireProject: async (input: { id: string }) => {
        calls.push(input.id)
        return { name: 'probe', revision: 1 }
      },
    })
    const response = await app.request(`/v1/projects/${id}/retire`, {
      method: 'POST',
      headers: { 'x-record-space': 'space-a' },
    })
    expect(response.status).toBe(200)
    expect(calls).toEqual([id])
  })

  test('CORS allows configured origins with credentials and omits headers otherwise', async () => {
    const app = appWith(identity, { allowedOrigins: ['https://hub.example.test'] })
    const allowed = await app.request('/v1/runs', {
      method: 'OPTIONS',
      headers: { Origin: 'https://hub.example.test', 'Access-Control-Request-Method': 'GET' },
    })
    expect(allowed.headers.get('access-control-allow-origin')).toBe('https://hub.example.test')
    expect(allowed.headers.get('access-control-allow-credentials')).toBe('true')
    const denied = await app.request('/v1/runs', {
      method: 'OPTIONS',
      headers: { Origin: 'https://other.example.test', 'Access-Control-Request-Method': 'GET' },
    })
    expect(denied.headers.get('access-control-allow-origin')).toBeNull()
  })
})
