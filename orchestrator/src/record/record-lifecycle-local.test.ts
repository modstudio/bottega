import type { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { fixtureProjectRecordId, migratedTestDatabase } from '../database/test-database.fixture.ts'
import { purgeLocalOrchestratorProject } from '../project/project-purge-local.ts'
import { STANDARD_OPEN_HOOKS } from '../runtime/store-hooks.ts'
import { lifecycleClientContract } from './lifecycle-client-contract.fixture.ts'
import { localLifecycleClient } from './record-lifecycle-local.ts'

describe('SQLite lifecycle client', () => {
  let database: Database
  let project: string
  beforeEach(() => {
    database = migratedTestDatabase()
    project = fixtureProjectRecordId(database)
  })
  afterEach(() => database.close())

  lifecycleClientContract(
    () => localLifecycleClient(database),
    () => project,
    (id) => {
      database
        .query(`UPDATE lifecycle_change SET lease_until='2000-01-01T00:00:00.000Z' WHERE id=?`)
        .run(id)
    },
  )

  test('project purge removes the change and all three children', async () => {
    const client = localLifecycleClient(database)
    const target = { destinationSpaceId: '' }
    const owner = { session: 'purge-owner', machine: 'purge-machine' }
    const flow = await client.openLifecycleFlow({ projectId: project, ...owner }, target)
    const fence = { ...owner, epoch: flow.epoch }
    await client.writeLifecycleAttempt(
      flow.id,
      { ...fence, stage: 'explore', attempt: 1, status: 'done' },
      target,
    )
    const resource = await client.writeLifecycleResourceIntent(
      flow.id,
      {
        ...fence,
        kind: 'tree',
        desired: 'present',
        observed: 'present',
      },
      target,
    )
    await client.takeLifecycleClaim(
      resource.id,
      { ...owner, holderKind: 'attempt', holderId: 'purge-holder' },
      target,
    )
    const removed = purgeLocalOrchestratorProject(database, project, 'run-fixture')
    for (const table of [
      'lifecycle_change',
      'lifecycle_stage_attempt',
      'lifecycle_resource',
      'lifecycle_claim',
    ])
      expect(removed).toContainEqual({ table, count: 1 })
  })

  test('configured record authority refuses local reads and writes of every lifecycle table', () => {
    const prior = process.env.BOTTEGA_RECORD_API_URL
    process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
    try {
      const guarded = STANDARD_OPEN_HOOKS.access!(database)
      for (const table of [
        'lifecycle_change',
        'lifecycle_stage_attempt',
        'lifecycle_resource',
        'lifecycle_claim',
      ]) {
        expect(() => guarded.query(`SELECT * FROM ${table}`).all()).toThrow(table)
        expect(() => guarded.run(`DELETE FROM ${table}`)).toThrow(table)
      }
    } finally {
      if (prior === undefined) delete process.env.BOTTEGA_RECORD_API_URL
      else process.env.BOTTEGA_RECORD_API_URL = prior
    }
  })
})
