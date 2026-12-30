import { afterEach, beforeEach, expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record-id.ts'
import {
  hostedRevision,
  hostedRow,
  installHostedRows,
} from '../../test/fixtures/doc-space-selection.ts'
import { withDocsMcpClient } from '../../test/fixtures/docs-mcp-client.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { db } from '../database/db.ts'
import { rememberActiveRecordSpace } from '../project-space.ts'
import { RecordApiRequestError } from '../record/record-api-client.ts'

let previousRecordUrl: string | undefined
beforeEach(() => {
  previousRecordUrl = process.env.BOTTEGA_RECORD_API_URL
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
})
afterEach(() => {
  if (previousRecordUrl === undefined) delete process.env.BOTTEGA_RECORD_API_URL
  else process.env.BOTTEGA_RECORD_API_URL = previousRecordUrl
  installRecordApiClient(createMemoryRecordApiClient())
})

test('docs MCP reads and writes the named document space outside the active space', async () => {
  rememberActiveRecordSpace(db(), 'personal-space')
  const other = {
    ...hostedRow('team-space', 'Team docs'),
    title: 'Team document',
    body: '---\nstatus: open\n---\n\nTeam document body.\n',
  }
  const active = { ...hostedRow('personal-space', 'Personal'), title: 'Personal document' }
  const effects: unknown[] = []
  const fixture = installHostedRows([active, other], {
    upsertDoc: async (input, destination) => {
      effects.push([input.id, destination.destinationSpaceId])
      return { id: other.id, revisionId: newRecordId() }
    },
    consumeDoc: async (id, _input, destination) => {
      effects.push([id, destination.destinationSpaceId])
      return { id, revisionId: newRecordId(), alreadyConsumed: false }
    },
    listRevisions: async (id, destination) => {
      expect(id).toBe(other.id)
      expect(destination?.destinationSpaceId).toBe('team-space')
      return [hostedRevision(other)]
    },
  })
  const address = { scope: 'global', slug: 'remote-global', space: 'Team docs' }
  const write = { ...address, reason: 'Verify the selected document space.' }
  await withDocsMcpClient(async (client) => {
    for (const [name, args] of [
      ['list_docs', { scope: 'global', space: 'Team docs' }],
      ['get_doc', address],
      ['get_doc', { ...address, audience: 'technical' }],
    ] as const) {
      const before = fixture.destinations.length
      const response = await client.callTool({ name, arguments: args })
      expect(fixture.destinations.slice(before), name).toEqual(['team-space'])
      expect(response.isError, name).not.toBe(true)
      expect(JSON.stringify(response.content), name).toContain('Team document')
      expect(JSON.stringify(response.content), name).not.toContain('Personal document')
    }
    const history = await client.callTool({ name: 'list_doc_revisions', arguments: address })
    expect(history.isError).not.toBe(true)
    expect(JSON.stringify(history.content)).toContain(hostedRevision(other).id)
    for (const [name, args] of [
      ['set_doc', { ...write, title: 'Revised', body: 'Revised content.' }],
      ['set_doc_status', { ...write, status: 'archived' }],
      ['consume_doc', address],
      ['remove_doc', write],
    ] as const) {
      const response = await client.callTool({ name, arguments: args })
      expect(response.isError, `${name} ${JSON.stringify(response.content)}`).not.toBe(true)
    }
  })
  expect(effects).toEqual(Array.from({ length: 3 }, () => [other.id, 'team-space']))
  expect(fixture.deletes).toEqual([{ id: other.id, destination: 'team-space' }])
  expect(fixture.rows()).toEqual([active])
})

test('named revision reads verify the hosted parent document space', async () => {
  const row = hostedRow('team-space', 'Team docs')
  const revision = hostedRevision(row)
  rememberActiveRecordSpace(db(), 'personal-space')
  installHostedRows([row], {
    async getDocRevision(id, destination) {
      if (id === revision.id && destination?.destinationSpaceId === row.spaceId) return revision
      throw new RecordApiRequestError('no revision', 'refused', 404)
    },
  })
  await withDocsMcpClient(async (client) => {
    const refused = await client.callTool({
      name: 'get_doc_revision',
      arguments: { id: revision.id, space: 'Personal' },
    })
    expect(refused.isError).toBe(true)
    expect(JSON.stringify(refused.content)).toContain('retry with --space Team docs')
    const allowed = await client.callTool({
      name: 'get_doc_revision',
      arguments: { id: revision.id, space: 'Team docs' },
    })
    expect(allowed.isError).not.toBe(true)
    expect(JSON.stringify(allowed.content)).toContain(revision.id)
  })
})
