import type { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record/schema.ts'
import { migratedTestDatabase } from '../database/test-database.fixture.ts'
import type { RecordIdentity } from './record-auth.ts'
import { recordDocOwnersCommand } from './record-doc-owner-command.ts'
import {
  buildDocOwnerReport,
  docOwnerReportExitCode,
  renderDocOwnerReport,
} from './record-doc-owner-report.ts'
import { gatherDocOwnerReport } from './record-doc-owner-report-gather.ts'

const facts = {
  declaredSpaces: { alpha: 'proj', beta: null },
  personalSpaceId: 'personal',
  memberships: [
    { spaceId: 'personal', slug: 'me', permission: 'write' },
    { spaceId: 'proj', slug: 'proj', permission: 'write' },
  ],
}
const settings = { scope: 'settings', subject: null, owner: 'u1', slug: 'machine' }
const alphaCanon = { scope: 'canon', subject: 'alpha', owner: null, slug: 'rule' }

describe('doc owner report decision', () => {
  test('counts project-less docs per space and lists local owner changes', () => {
    const report = buildDocOwnerReport({
      hosted: [
        { spaceId: 'personal', slug: 'me', personal: true, docs: [settings, alphaCanon] },
        { spaceId: 'proj', slug: 'proj', personal: false, docs: [settings, alphaCanon] },
      ],
      local: [
        { ...settings, spaceId: 'proj' },
        { ...alphaCanon, spaceId: 'proj' },
        { ...alphaCanon, slug: 'other', spaceId: 'personal' },
        { scope: 'canon', subject: 'ghost', owner: null, slug: 'x', spaceId: 'proj' },
        { scope: 'canon', subject: 'beta', owner: null, slug: 'y', spaceId: 'proj' },
      ],
      facts,
    })
    expect(
      report.hosted.map((space) => ('projectLess' in space ? space.projectLess.length : -1)),
    ).toEqual([1, 1])
    expect(report.localChanges).toEqual([
      { address: { ...settings }, stored: 'proj', owner: 'personal' },
      { address: { ...alphaCanon, slug: 'other' }, stored: 'personal', owner: 'proj' },
      {
        address: { scope: 'canon', subject: 'ghost', owner: null, slug: 'x' },
        stored: 'proj',
        owner: 'personal',
      },
    ])
    expect(report.localUndetermined.map((row) => row.address.subject)).toEqual(['beta'])
    expect(docOwnerReportExitCode(report)).toBe(0)
    expect(renderDocOwnerReport(report)).toContain('settings/-/machine (owner u1)')
  })

  test('an unreadable space is named, never zero, and fails the exit code', () => {
    const report = buildDocOwnerReport({
      hosted: [{ spaceId: 'proj', slug: 'proj', personal: false, failure: 'connection refused' }],
      local: [],
      facts,
    })
    const text = renderDocOwnerReport(report)
    expect(text).toContain('proj (proj): could not be read — connection refused')
    expect(text).toContain('1 hosted space(s) could not be read (proj)')
    expect(text).not.toContain('proj (proj): 0')
    expect(docOwnerReportExitCode(report)).toBe(1)
  })
})

describe('doc owner report gathering', () => {
  const identity = {
    user: { id: 'u', email: 'u@example.test' },
    activeSpaceId: 'proj',
    personalSpaceId: 'personal',
    memberships: [
      { space_id: 'personal', slug: 'me', permission: 'write' },
      { space_id: 'proj', slug: 'proj', permission: 'write' },
    ],
  } as unknown as RecordIdentity

  function localStore(): Database {
    const local = migratedTestDatabase()
    local
      .query(
        `INSERT INTO project (record_id,name,path,settings) VALUES (?,'alpha','/alpha','{"space":"proj"}')`,
      )
      .run(newRecordId())
    local
      .query(
        `INSERT INTO doc (record_id,scope,subject,slug,title,body,delivery,created_at,updated_at,audiences,owner,space_id)
         VALUES (?,'settings',NULL,'machine','T','B','demand','a','a','["technical"]','u1','proj')`,
      )
      .run(newRecordId())
    return local
  }

  test('pages each membership space and flags a space that fails to list', async () => {
    using local = localStore()
    const requested: Array<string | undefined> = []
    const client = {
      whoami: async () => identity,
      listDocs: async (
        query: { cursor?: string | null },
        destination?: { destinationSpaceId?: string },
      ) => {
        requested.push(destination?.destinationSpaceId)
        if (destination?.destinationSpaceId === 'proj') throw new Error('forbidden')
        return query.cursor
          ? { items: [{ ...alphaCanon }], nextCursor: null }
          : { items: [{ ...settings }], nextCursor: 'next' }
      },
    }
    const report = await gatherDocOwnerReport(local, client as never)
    expect(requested.sort()).toEqual(['personal', 'personal', 'proj'])
    expect(report.hosted).toEqual([
      { spaceId: 'personal', slug: 'me', personal: true, projectLess: [settings] },
      { spaceId: 'proj', slug: 'proj', personal: false, failure: 'forbidden' },
    ])
    expect(report.localChanges).toHaveLength(1)
    expect(docOwnerReportExitCode(report)).toBe(1)
  })

  test('an unreadable hosted row fails its space', async () => {
    using local = localStore()
    const client = {
      whoami: async () => identity,
      listDocs: async () => ({
        items: [],
        unreadable: [{ id: 'd1', reason: 'bad row' }],
        nextCursor: null,
      }),
    }
    const report = await gatherDocOwnerReport(local, client as never)
    expect(report.hosted.every((space) => 'failure' in space)).toBe(true)
  })

  test('the command prints the report and sets the exit code', async () => {
    using local = localStore()
    const lines: string[] = []
    let code = -1
    await recordDocOwnersCommand(
      { log: (value) => lines.push(value), exitCode: (value) => (code = value) },
      local,
      async () =>
        buildDocOwnerReport({
          hosted: [{ spaceId: 'proj', slug: 'proj', personal: false, failure: 'down' }],
          local: [],
          facts,
        }),
    )
    expect(code).toBe(1)
    expect(lines.join('\n')).toContain('could not be read — down')
  })
})
