import { afterEach, expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record/schema.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { db } from '../database/db.ts'
import { rememberProjectSpace } from '../project-space-cache.ts'
import { applyWorkflowCatalogueRow } from '../record/record-cache-workflow.fixture.ts'
import {
  importStepCatalogue,
  productionStepCatalogue,
  promoteStepCatalogue as promoteStepCatalogueService,
  setStepCatalogue as setStepCatalogueService,
} from './step-catalogue.ts'
import { sharedPromotionTargetSpaces } from './workflow-shared-promotion-store.ts'

const SPACE = '01990000-0000-7000-8000-000000000223'
const ACTIVE_SPACE = '01990000-0000-7000-8000-000000000225'
const setStepCatalogue = (definition: unknown, reason: string) =>
  setStepCatalogueService(definition, reason, undefined, undefined, SPACE)
const promoteStepCatalogue = (
  n: number,
  reason: string,
  author?: string,
  database?: ReturnType<typeof db>,
  project?: string,
) => promoteStepCatalogueService(n, reason, author, database, project, project ? undefined : SPACE)
const at = '2026-10-18T12:00:00.000Z'
const whoami = async () => ({
  user: { id: newRecordId() },
  activeSpaceId: ACTIVE_SPACE,
  personalSpaceId: ACTIVE_SPACE,
  memberships: [],
})

test('hosted catalogue promotion selects the project space instead of the active space', async () => {
  const local = db()
  const project = 'catalogue-promotion-project'
  const projectSpace = '01990000-0000-7000-8000-000000000224'
  const ownerId = newRecordId()
  const versionId = newRecordId()
  const definition = productionStepCatalogue(local).definition
  rememberProjectSpace(local, project, projectSpace)
  local.exec(
    "INSERT INTO record_install_binding(id,bound_at) VALUES (1,'2026-10-31') ON CONFLICT DO NOTHING",
  )
  applyWorkflowCatalogueRow(local, 'step_catalogue', {
    id: ownerId,
    spaceId: projectSpace,
    slug: 'shared',
    createdAt: at,
    updatedAt: at,
  })
  applyWorkflowCatalogueRow(local, 'step_catalogue_version', {
    id: versionId,
    spaceId: projectSpace,
    ownerId,
    n: 1,
    status: 'draft',
    definition: JSON.stringify(definition),
    author: 'test',
    reason: 'fixture',
    createdAt: at,
    promotedAt: null,
    retiredAt: null,
    updatedAt: at,
  })

  const destinations: string[] = []
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  installRecordApiClient({
    ...createMemoryRecordApiClient(),
    whoami: async () => ({
      ...(await whoami()),
      memberships: [
        {
          space_id: projectSpace,
          name: 'Project space',
          slug: 'project-space',
          role: 'owner',
          permission: 'write',
        },
      ],
    }),
    async listWorkflowCatalogue(table, _query, destination) {
      if (!destination?.destinationSpaceId) throw new Error('test expected a destination space')
      destinations.push(destination.destinationSpaceId)
      if (table === 'step_catalogue')
        return {
          items: [
            {
              id: ownerId,
              spaceId: projectSpace,
              slug: 'shared',
              generation: 1,
              createdAt: at,
              updatedAt: at,
            },
          ],
          nextCursor: null,
        }
      if (table === 'step_catalogue_version')
        return {
          items: [
            {
              id: versionId,
              spaceId: projectSpace,
              ownerId,
              n: 1,
              status: 'draft',
              definition: JSON.stringify(definition),
              author: 'test',
              reason: 'fixture',
              createdAt: at,
              promotedAt: null,
              retiredAt: null,
              updatedAt: at,
            },
          ],
          nextCursor: null,
        }
      return { items: [], nextCursor: null }
    },
    async promoteWorkflow(input, destination) {
      if (!destination?.destinationSpaceId) throw new Error('test expected a destination space')
      destinations.push(destination.destinationSpaceId)
      return {
        identity: {
          id: ownerId,
          spaceId: projectSpace,
          slug: 'shared',
          generation: 1,
          createdAt: at,
          updatedAt: at,
        },
        versions: [
          {
            id: versionId,
            spaceId: projectSpace,
            ownerId,
            n: input.n,
            status: 'production',
            definition: JSON.stringify(definition),
            author: 'test',
            reason: 'fixture',
            createdAt: at,
            promotedAt: at,
            retiredAt: null,
            updatedAt: at,
          },
        ],
        events: [],
      }
    },
  })

  expect(await promoteStepCatalogue(1, 'promote', 'test', local, project)).toMatchObject({
    version: 1,
    changedSpaces: [projectSpace],
  })
  expect(destinations).not.toContain(ACTIVE_SPACE)
  expect(new Set(destinations)).toEqual(new Set([projectSpace]))
})

afterEach(() => {
  delete process.env.BOTTEGA_RECORD_API_URL
  installRecordApiClient(createMemoryRecordApiClient())
})

test('hosted catalogue import keeps an undeclared value that hosted set refuses', async () => {
  const production = productionStepCatalogue(db()).definition
  const definition = {
    ...production,
    steps: production.steps.map((step, index) =>
      index ? step : { ...step, autonomy: 'next-autonomy' },
    ),
  }
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  installRecordApiClient({
    ...createMemoryRecordApiClient(),
    whoami,
    async draftWorkflow() {
      throw new Error('reached hosted draft')
    },
  })

  await expect(
    importStepCatalogue(definition, 'branch value', 'test', db(), undefined, undefined, SPACE),
  ).rejects.toThrow('reached hosted draft')
  await expect(setStepCatalogue(definition, 'branch value')).rejects.toThrow('invalid autonomy')
})

test('hosted catalogue set and promote are inert on failure and adopt hosted ids on success', async () => {
  const local = db(),
    definition = productionStepCatalogue(local).definition,
    localCounts = local
      .query(
        `SELECT
          (SELECT COUNT(*) FROM step_catalogue WHERE space_id IS NULL) identities,
          (SELECT COUNT(*) FROM step_catalogue_version WHERE space_id IS NULL) versions,
          (SELECT COUNT(*) FROM step_catalogue_event WHERE space_id IS NULL) events`,
      )
      .get(),
    ownerId = newRecordId(),
    versionId = newRecordId(),
    setEventId = newRecordId(),
    writeDestinations: (string | undefined)[] = []
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  installRecordApiClient({
    ...createMemoryRecordApiClient(),
    whoami,
    async draftWorkflow() {
      throw new Error('hosted catalogue set failed')
    },
  })
  await expect(setStepCatalogue(definition, 'set')).rejects.toThrow('hosted catalogue set failed')
  expect(local.query('SELECT COUNT(*) n FROM step_catalogue WHERE space_id=?').get(SPACE)).toEqual({
    n: 0,
  })

  installRecordApiClient({
    ...createMemoryRecordApiClient(),
    whoami,
    async listWorkflowCatalogue(table) {
      if (table === 'step_catalogue')
        return {
          items: [
            {
              id: ownerId,
              spaceId: SPACE,
              slug: 'shared',
              generation: 1,
              createdAt: at,
              updatedAt: at,
            },
          ],
          nextCursor: null,
        }
      if (table === 'step_catalogue_version')
        return {
          items: [
            {
              id: versionId,
              spaceId: SPACE,
              ownerId,
              n: 1,
              status: 'draft',
              definition: JSON.stringify(definition),
              author: 'unknown',
              reason: 'set',
              createdAt: at,
              promotedAt: null,
              retiredAt: null,
              updatedAt: at,
            },
          ],
          nextCursor: null,
        }
      return { items: [], nextCursor: null }
    },
    async draftWorkflow(_input, destination) {
      writeDestinations.push(destination?.destinationSpaceId)
      return {
        identity: {
          id: ownerId,
          spaceId: SPACE,
          slug: 'shared',
          generation: 1,
          createdAt: at,
          updatedAt: at,
        },
        versions: [
          {
            id: versionId,
            spaceId: SPACE,
            ownerId,
            n: 1,
            status: 'draft',
            definition: JSON.stringify(definition),
            author: 'unknown',
            reason: 'set',
            createdAt: at,
            promotedAt: null,
            retiredAt: null,
            updatedAt: at,
          },
        ],
        events: [
          {
            id: setEventId,
            spaceId: SPACE,
            ownerVersionId: versionId,
            event: 'set',
            author: 'unknown',
            reason: 'set',
            sessionId: null,
            at,
          },
        ],
      }
    },
    async promoteWorkflow() {
      throw new Error('hosted catalogue promote failed')
    },
  })
  expect((await setStepCatalogue(definition, 'set')).n).toBe(1)
  await expect(promoteStepCatalogue(1, 'promote')).rejects.toThrow(
    'hosted catalogue promote failed',
  )
  expect(
    local.query('SELECT status FROM step_catalogue_version WHERE record_id=?').get(versionId),
  ).toEqual({
    status: 'draft',
  })

  const promoteEventId = newRecordId()
  installRecordApiClient({
    ...createMemoryRecordApiClient(),
    whoami,
    async listWorkflowCatalogue(table) {
      if (table === 'step_catalogue')
        return {
          items: [
            {
              id: ownerId,
              spaceId: SPACE,
              slug: 'shared',
              generation: 1,
              createdAt: at,
              updatedAt: at,
            },
          ],
          nextCursor: null,
        }
      if (table === 'step_catalogue_version')
        return {
          items: [
            {
              id: versionId,
              spaceId: SPACE,
              ownerId,
              n: 1,
              status: 'draft',
              definition: JSON.stringify(definition),
              author: 'unknown',
              reason: 'set',
              createdAt: at,
              promotedAt: null,
              retiredAt: null,
              updatedAt: at,
            },
          ],
          nextCursor: null,
        }
      return { items: [], nextCursor: null }
    },
    async promoteWorkflow(_input, destination) {
      writeDestinations.push(destination?.destinationSpaceId)
      return {
        identity: {
          id: ownerId,
          spaceId: SPACE,
          slug: 'shared',
          generation: 1,
          createdAt: at,
          updatedAt: at,
        },
        versions: [
          {
            id: versionId,
            spaceId: SPACE,
            ownerId,
            n: 1,
            status: 'production',
            definition: JSON.stringify(definition),
            author: 'unknown',
            reason: 'set',
            createdAt: at,
            promotedAt: at,
            retiredAt: null,
            updatedAt: at,
          },
        ],
        events: [
          {
            id: promoteEventId,
            spaceId: SPACE,
            ownerVersionId: versionId,
            event: 'promote',
            author: 'unknown',
            reason: 'promote',
            sessionId: null,
            at,
          },
        ],
      }
    },
  })
  expect(await promoteStepCatalogue(1, 'promote')).toEqual({
    version: 1,
    changedSpaces: [SPACE],
    overrideSpaces: [],
    pinnedSpaces: [],
  })
  expect(writeDestinations).toEqual([SPACE, SPACE])
  expect(
    local
      .query(
        `SELECT
        (SELECT COUNT(*) FROM step_catalogue WHERE space_id=?1) identities,
        (SELECT COUNT(*) FROM step_catalogue_version WHERE space_id=?1) versions,
        (SELECT COUNT(*) FROM step_catalogue_event WHERE space_id=?1) events`,
      )
      .get(ACTIVE_SPACE),
  ).toEqual({ identities: 0, versions: 0, events: 0 })
  expect(local.query('SELECT record_id FROM step_catalogue WHERE space_id=?').get(SPACE)).toEqual({
    record_id: ownerId,
  })
  expect(
    local.query('SELECT record_id FROM step_catalogue_version WHERE space_id=?').get(SPACE),
  ).toEqual({
    record_id: versionId,
  })
  expect(
    local.query('SELECT record_id FROM step_catalogue_event WHERE record_id=?').get(promoteEventId),
  ).toEqual({
    record_id: promoteEventId,
  })
  expect(
    local
      .query(
        `SELECT
        (SELECT COUNT(*) FROM step_catalogue WHERE space_id IS NULL) identities,
        (SELECT COUNT(*) FROM step_catalogue_version WHERE space_id IS NULL) versions,
        (SELECT COUNT(*) FROM step_catalogue_event WHERE space_id IS NULL) events`,
      )
      .get(),
  ).toEqual(localCounts)
})

test('bound catalogue promotion never backfills or promotes a NULL-space copy', async () => {
  const local = db()
  const definition = productionStepCatalogue(local).definition
  local.exec(
    "INSERT INTO record_install_binding(id,bound_at) VALUES (1,'2026-10-23') ON CONFLICT DO NOTHING",
  )
  const nextN = local
    .query<{ n: number }, []>('SELECT MAX(n)+1 n FROM step_catalogue_version')
    .get()!.n
  const ownerId = newRecordId()
  const versionId = newRecordId()
  const promoteEventId = newRecordId()
  const nullCounts = local
    .query(
      `SELECT
        (SELECT COUNT(*) FROM step_catalogue WHERE space_id IS NULL) identities,
        (SELECT COUNT(*) FROM step_catalogue_version WHERE space_id IS NULL) versions,
        (SELECT COUNT(*) FROM step_catalogue_event WHERE space_id IS NULL) events`,
    )
    .get()
  applyWorkflowCatalogueRow(local, 'step_catalogue', {
    id: ownerId,
    spaceId: SPACE,
    slug: 'shared',
    generation: 1,
    createdAt: at,
    updatedAt: at,
  })
  applyWorkflowCatalogueRow(local, 'step_catalogue_version', {
    id: versionId,
    spaceId: SPACE,
    ownerId,
    n: nextN,
    status: 'draft',
    definition: JSON.stringify(definition),
    author: 'architect',
    reason: 'bound promotion fixture',
    createdAt: at,
    promotedAt: null,
    retiredAt: null,
    updatedAt: at,
  })
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  installRecordApiClient({
    ...createMemoryRecordApiClient(),
    whoami,
    async listWorkflowCatalogue(table) {
      if (table === 'step_catalogue')
        return {
          items: [
            {
              id: ownerId,
              spaceId: SPACE,
              slug: 'shared',
              generation: 1,
              createdAt: at,
              updatedAt: at,
            },
          ],
          nextCursor: null,
        }
      if (table === 'step_catalogue_version')
        return {
          items: [
            {
              id: versionId,
              spaceId: SPACE,
              ownerId,
              n: nextN,
              status: 'draft',
              definition: JSON.stringify(definition),
              author: 'architect',
              reason: 'bound promotion fixture',
              createdAt: at,
              promotedAt: null,
              retiredAt: null,
              updatedAt: at,
            },
          ],
          nextCursor: null,
        }
      return { items: [], nextCursor: null }
    },
    async promoteWorkflow() {
      return {
        identity: {
          id: ownerId,
          spaceId: SPACE,
          slug: 'shared',
          generation: 1,
          createdAt: at,
          updatedAt: at,
        },
        versions: [
          {
            id: versionId,
            spaceId: SPACE,
            ownerId,
            n: nextN,
            status: 'production',
            definition: JSON.stringify(definition),
            author: 'architect',
            reason: 'bound promotion fixture',
            createdAt: at,
            promotedAt: at,
            retiredAt: null,
            updatedAt: at,
          },
        ],
        events: [
          {
            id: promoteEventId,
            spaceId: SPACE,
            ownerVersionId: versionId,
            event: 'promote',
            author: 'architect',
            reason: 'promote',
            sessionId: null,
            at,
          },
        ],
      }
    },
  })

  expect(await promoteStepCatalogue(nextN, 'promote')).toEqual({
    version: nextN,
    changedSpaces: [SPACE],
    overrideSpaces: [],
    pinnedSpaces: [],
  })
  expect(sharedPromotionTargetSpaces(local, [SPACE])).toEqual([SPACE])
  expect(
    local
      .query(
        `SELECT
          (SELECT COUNT(*) FROM step_catalogue WHERE space_id IS NULL) identities,
          (SELECT COUNT(*) FROM step_catalogue_version WHERE space_id IS NULL) versions,
          (SELECT COUNT(*) FROM step_catalogue_event WHERE space_id IS NULL) events`,
      )
      .get(),
  ).toEqual(nullCounts)
})

test('hosted catalogue promotion does not call the API when it removes a live reference', async () => {
  const local = db(),
    production = productionStepCatalogue(local).definition,
    referenced = production.steps[0]!,
    catalogueId = newRecordId(),
    productionVersionId = newRecordId(),
    draftVersionId = newRecordId(),
    workflowId = newRecordId()
  applyWorkflowCatalogueRow(local, 'step_catalogue', {
    id: catalogueId,
    spaceId: SPACE,
    slug: 'shared',
    createdAt: at,
    updatedAt: at,
  })
  for (const row of [
    {
      id: productionVersionId,
      n: 1,
      status: 'production',
      definition: production,
      promotedAt: at,
    },
    {
      id: draftVersionId,
      n: 2,
      status: 'draft',
      definition: { ...production, steps: production.steps.slice(1) },
      promotedAt: null,
    },
  ])
    applyWorkflowCatalogueRow(local, 'step_catalogue_version', {
      ...row,
      spaceId: SPACE,
      ownerId: catalogueId,
      definition: JSON.stringify(row.definition),
      author: 'test',
      reason: 'test',
      createdAt: at,
      retiredAt: null,
      updatedAt: at,
    })
  applyWorkflowCatalogueRow(local, 'workflow', {
    id: workflowId,
    spaceId: SPACE,
    slug: 'live-flow',
    createdAt: at,
    updatedAt: at,
  })
  applyWorkflowCatalogueRow(local, 'workflow_version', {
    id: newRecordId(),
    spaceId: SPACE,
    ownerId: workflowId,
    n: 1,
    status: 'production',
    definition: JSON.stringify({
      title: 'Live flow',
      description: '',
      arguments: [],
      modes: [{ slug: 'default', title: 'Default', default: true, steps: [referenced.slug] }],
    }),
    author: 'test',
    reason: 'test',
    createdAt: at,
    promotedAt: at,
    retiredAt: null,
    updatedAt: at,
  })
  let calls = 0
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  installRecordApiClient({
    ...createMemoryRecordApiClient(),
    whoami,
    async listWorkflowCatalogue(table) {
      if (table === 'step_catalogue')
        return {
          items: [
            {
              id: catalogueId,
              spaceId: SPACE,
              slug: 'shared',
              generation: 1,
              createdAt: at,
              updatedAt: at,
            },
          ],
          nextCursor: null,
        }
      if (table === 'step_catalogue_version')
        return {
          items: [
            {
              id: productionVersionId,
              spaceId: SPACE,
              ownerId: catalogueId,
              n: 1,
              status: 'production',
              definition: JSON.stringify(production),
              author: 'test',
              reason: 'test',
              createdAt: at,
              promotedAt: at,
              retiredAt: null,
              updatedAt: at,
            },
            {
              id: draftVersionId,
              spaceId: SPACE,
              ownerId: catalogueId,
              n: 2,
              status: 'draft',
              definition: JSON.stringify({ ...production, steps: production.steps.slice(1) }),
              author: 'test',
              reason: 'test',
              createdAt: at,
              promotedAt: null,
              retiredAt: null,
              updatedAt: at,
            },
          ],
          nextCursor: null,
        }
      if (table === 'workflow')
        return {
          items: [
            {
              id: workflowId,
              spaceId: SPACE,
              slug: 'live-flow',
              generation: 1,
              createdAt: at,
              updatedAt: at,
            },
          ],
          nextCursor: null,
        }
      if (table === 'workflow_version')
        return {
          items: [
            {
              id: newRecordId(),
              spaceId: SPACE,
              ownerId: workflowId,
              n: 1,
              status: 'production',
              definition: JSON.stringify({
                title: 'Live flow',
                description: '',
                arguments: [],
                modes: [
                  { slug: 'default', title: 'Default', default: true, steps: [referenced.slug] },
                ],
              }),
              author: 'test',
              reason: 'test',
              createdAt: at,
              promotedAt: at,
              retiredAt: null,
              updatedAt: at,
            },
          ],
          nextCursor: null,
        }
      return { items: [], nextCursor: null }
    },
    async promoteWorkflow() {
      calls++
      throw new Error('API must not be called')
    },
  })

  await expect(promoteStepCatalogue(2, 'remove live reference')).rejects.toThrow(
    'refusing shared workflow promotion for "shared step catalogue": space local catalogue follower planned version 2 cannot carry the workflow: step catalogue changes references used by production workflows',
  )
  expect(calls).toBe(0)
})
