import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withRequestedSpace } from '../../../shared/command-space.ts'
import { gitToplevel } from '../../../shared/git.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { withDocsMcpClient } from '../../test/fixtures/docs-mcp-client.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { db } from '../database/db.ts'
import { projectAt, upsertProject } from '../project/projects.ts'
import { rememberProjectSpace } from '../project-space-cache.ts'
import { applyWorkflowCatalogueRow } from '../record/record-cache-workflow.fixture.ts'
import { requiredHostedCommandSpace } from '../record/record-command-space.ts'
import { encodeRecordCursor } from '../record/record-cursor.ts'
import type { RecordWorkflowWriteResponse } from '../record/record-workflow-contract.ts'
import { forkCatalogueCommand } from './workflow-catalogue-commands.ts'
import { retireWorkflowCommand, setWorkflowCommand } from './workflow-commands.ts'
import {
  catalogueVersionsCommand,
  listWorkflowCommand,
  renderCheckCommand,
  showCatalogueCommand,
  showWorkflowCommand,
  workflowVersionsCommand,
} from './workflow-definition-commands.ts'
import { registerCurrentWorkflowProject } from './workflow-store.fixture.ts'

test('a local-only workflow write needs no space and makes no hosted call', async () => {
  let whoamiCalls = 0
  installRecordApiClient({
    ...createMemoryRecordApiClient(),
    async whoami() {
      whoamiCalls += 1
      throw new Error('local workflow destination reached the hosted record')
    },
  })
  try {
    expect(await requiredHostedCommandSpace('workflow set')).toBe('')
    expect(whoamiCalls).toBe(0)
  } finally {
    installRecordApiClient(null)
  }
})

test('workflow set refuses a missing owner before any hosted call', async () => {
  const root = mkdtempSync(join(tmpdir(), 'workflow-owner-edge-'))
  const file = join(root, 'workflow.json')
  writeFileSync(
    file,
    JSON.stringify({ title: 'Fixture', description: 'Fixture', arguments: [], modes: [] }),
  )
  let hostedCalls = 0
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  installRecordApiClient({
    ...createMemoryRecordApiClient(),
    async whoami() {
      hostedCalls += 1
      throw new Error('workflow owner refusal reached the hosted record')
    },
  })
  try {
    await expect(
      setWorkflowCommand(['workflow', 'set', 'fixture', '--file', file], () => {}),
    ).rejects.toThrow('workflow set writes to a record space and names none; pass --space <slug>')
    expect(hostedCalls).toBe(0)
  } finally {
    delete process.env.BOTTEGA_RECORD_API_URL
    installRecordApiClient(null)
    rmSync(root, { recursive: true, force: true })
  }
})

test('workflow definitions read the typed space from inside a project in another space', async () => {
  const client = createMemoryRecordApiClient()
  const active = newRecordId()
  const other = newRecordId()
  const cwd = gitToplevel(process.cwd())!
  const at = '2026-10-18T12:00:00.000Z'
  upsertProject({
    recordId: newRecordId(),
    name: 'workflow-read-owner',
    path: cwd,
    settings: { space: 'active' },
  })
  expect(projectAt(cwd)?.name).toBe('workflow-read-owner')
  upsertProject({
    recordId: newRecordId(),
    name: 'workflow-read-selected',
    path: '/fixture/workflow-read-selected',
    settings: { space: 'other' },
  })
  const identity = (slug: string) => ({
    id: newRecordId(),
    spaceId: other,
    slug,
    generation: 1,
    createdAt: at,
    updatedAt: at,
  })
  const workflow = identity('live-flow')
  const catalogue = identity('shared')
  const production = (parent: ReturnType<typeof identity>, definition: object) => ({
    id: newRecordId(),
    spaceId: other,
    ownerId: parent.id,
    n: 1,
    status: 'production',
    definition: JSON.stringify(definition),
    author: 'test',
    reason: 'fixture',
    createdAt: at,
    promotedAt: at,
    retiredAt: null,
    updatedAt: at,
  })
  const rows = {
    workflow: [workflow],
    workflow_version: [
      production(workflow, {
        title: 'Live flow',
        description: '',
        arguments: [],
        modes: [],
      }),
    ],
    workflow_event: [],
    step_catalogue: [catalogue],
    step_catalogue_version: [production(catalogue, { steps: [], sequences: [] })],
    step_catalogue_event: [],
  }
  let failure = false
  let membershipReads = 0
  installRecordApiClient({
    ...client,
    whoami: async () => {
      membershipReads++
      return {
        ...(await client.whoami()),
        activeSpaceId: active,
        memberships: [
          { space_id: active, slug: 'active', permission: 'write' },
          { space_id: other, slug: 'other', permission: 'write' },
        ],
      }
    },
    async listWorkflowCatalogue(table, _query, destination) {
      expect(destination?.destinationSpaceId).toBe(other)
      if (failure) throw new Error('record unreachable')
      return { items: rows[table], nextCursor: null }
    },
  })
  const output: unknown[] = []
  const print = (value: unknown) => output.push(value)
  const options = { cwd }
  const list = () => listWorkflowCommand(print, options)
  try {
    const local = db()
    const before = local.serialize()
    await withRequestedSpace('other', async () => {
      await list()
      await showWorkflowCommand(['workflow', 'show', 'live-flow'], print, options)
      await workflowVersionsCommand(['workflow', 'versions', 'live-flow'], print, options)
      await showCatalogueCommand(['catalogue', 'show'], print, options)
      await catalogueVersionsCommand(print, options)
    })
    expect(output).toMatchObject([
      [{ slug: 'live-flow', title: 'Live flow', production_n: 1, draft_n: null }],
      { n: 1, space_id: other },
      [{ n: 1, status: 'production', reason: 'fixture' }],
      { n: 1, space_id: other },
      [{ n: 1, status: 'production', reason: 'fixture' }],
    ])
    const renderOutput: string[] = []
    const beforeRender = membershipReads
    await withRequestedSpace('other', () =>
      renderCheckCommand(true, {
        log: (line) => renderOutput.push(String(line)),
        error: () => {},
        setExitCode: () => {},
      }),
    )
    expect(membershipReads - beforeRender).toBe(1)
    expect(JSON.parse(renderOutput[0]!).checkedSpaces).toEqual([
      { project: 'workflow-read-selected', spaces: [other] },
    ])
    await withDocsMcpClient(async (client) => {
      const result = await client.callTool({
        name: 'list_workflows',
        arguments: { space: 'other' },
      })
      expect(result.isError).not.toBe(true)
      expect(result.content).toEqual([{ type: 'text', text: JSON.stringify(output[0]) }])
    })
    expect(local.serialize()).toEqual(before)
    failure = true
    await expect(withRequestedSpace('other', list)).rejects.toThrow(
      'could not read the workflow catalogue in space other: record unreachable',
    )
    expect(output).toHaveLength(5)
    expect(local.serialize()).toEqual(before)
  } finally {
    installRecordApiClient(null)
  }
})

test('workflow retire and catalogue fork write to an uncached typed space', async () => {
  const client = createMemoryRecordApiClient()
  const active = newRecordId()
  const other = newRecordId()
  const at = '2026-10-18T12:00:00.000Z'
  const local = db()
  registerCurrentWorkflowProject('fork-project')
  rememberProjectSpace(local, 'fork-project', active)
  const projectCatalogue = {
    id: newRecordId(),
    spaceId: active,
    slug: 'shared',
    generation: 1,
    createdAt: at,
    updatedAt: at,
  }
  const otherCatalogue = { ...projectCatalogue, id: newRecordId(), spaceId: other }
  const source = (
    owner: typeof projectCatalogue,
    title: string,
  ): RecordWorkflowWriteResponse['versions'][number] => ({
    id: newRecordId(),
    spaceId: owner.spaceId,
    ownerId: owner.id,
    n: 1,
    status: 'production',
    definition: JSON.stringify({ steps: [], sequences: [], title }),
    author: 'test',
    reason: 'fixture',
    createdAt: at,
    promotedAt: at,
    retiredAt: null,
    updatedAt: at,
  })
  const localVersion = source(projectCatalogue, 'Active definition')
  const remoteVersion = source(otherCatalogue, 'Other definition')
  const workflow = { ...otherCatalogue, id: newRecordId(), slug: 'live-flow' }
  const workflowVersion = {
    ...source(workflow, 'Live flow'),
    definition: JSON.stringify({ title: 'Live flow', description: '', arguments: [], modes: [] }),
  }
  const rows = {
    workflow: [workflow],
    workflow_version: [workflowVersion],
    workflow_event: [],
    step_catalogue: [otherCatalogue],
    step_catalogue_version: [remoteVersion],
    step_catalogue_event: [],
  }
  applyWorkflowCatalogueRow(local, 'step_catalogue', projectCatalogue)
  applyWorkflowCatalogueRow(local, 'step_catalogue_version', localVersion)
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  installRecordApiClient({
    ...client,
    whoami: async () => ({
      ...(await client.whoami()),
      activeSpaceId: active,
      memberships: [
        { space_id: active, slug: 'active', permission: 'write' },
        { space_id: other, slug: 'other', permission: 'write' },
      ],
    }),
    async listWorkflowCatalogue(table, _query, destination) {
      expect(destination?.destinationSpaceId).toBe(other)
      const items = rows[table]
      const last = items.at(-1)
      return {
        items,
        nextCursor: null,
        ...(last ? { endCursor: encodeRecordCursor({ at, id: last.id }) } : {}),
      }
    },
    async retireWorkflow(input, destination) {
      expect(destination.destinationSpaceId).toBe(other)
      expect(input).toMatchObject({ kind: 'workflow', expectedProductionVersion: 1 })
      const retired = { ...workflowVersion, status: 'retired' as const, retiredAt: at }
      rows.workflow_version = [retired]
      return { identity: workflow, versions: [retired], events: [] }
    },
    async draftWorkflow(input, destination) {
      expect(input).toMatchObject({ event: 'fork', from: 1 })
      expect(destination.destinationSpaceId).toBe(other)
      return {
        identity: otherCatalogue,
        versions: [
          { ...remoteVersion, id: newRecordId(), n: 2, status: 'draft', promotedAt: null },
        ],
        events: [],
      }
    },
  })
  const output: unknown[] = []
  try {
    await withRequestedSpace('other', () =>
      retireWorkflowCommand(
        ['workflow', 'retire', 'live-flow', '1', '--reason', 'fixture'],
        (row) => output.push(row),
      ),
    )
    await withRequestedSpace('other', () =>
      forkCatalogueCommand(
        ['catalogue', 'fork', '--from', '1', '--reason', 'fixture'],
        (row) => output.push(row),
        { cwd: process.cwd() },
      ),
    )
    expect(output).toMatchObject([
      { n: 1, status: 'retired', space_id: other },
      { n: 2, space_id: other },
    ])
    expect(
      local
        .query('SELECT definition FROM step_catalogue_version WHERE space_id=? AND n=2')
        .get(other),
    ).toEqual({ definition: remoteVersion.definition })
    expect(
      local.query('SELECT n,definition FROM step_catalogue_version WHERE space_id=?').all(active),
    ).toEqual([{ n: 1, definition: localVersion.definition }])
  } finally {
    delete process.env.BOTTEGA_RECORD_API_URL
    installRecordApiClient(null)
  }
})
