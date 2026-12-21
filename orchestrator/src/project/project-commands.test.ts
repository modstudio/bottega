import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import * as projectFixtures from '../../test/fixtures/project.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { db, writableDb } from '../database/db.ts'
import { effectiveProjectSpace, rememberActiveRecordSpace } from '../project-space.ts'
import { rememberProjectSpace } from '../project-space-cache.ts'
import { runtimeConfigInputForTarget } from '../config-store/runtime.ts'
import { readRecordInstallBinding } from '../record/install-binding.ts'
import { RecordApiRequestError } from '../record/record-api-client.ts'
import { pullRecordCataloguesForSpace } from '../record/record-cache-catalogues.ts'
import { applyLensCatalogueRow } from '../record/record-cache-lens.ts'
import { RecordProjectSpaceConflictError } from '../record/record-project-space-contract.ts'
import { projectVisibilityLookup } from './project-visibility-credential.ts'
import { fillAbsentProjectSettings, projectCommand } from './project-commands.ts'
import { type Project, projectByName, projects, retireProject, upsertProject } from './projects.ts'

function createProjectRecordApiClient() {
  return {
    ...createMemoryRecordApiClient(),
    whoami: async () => ({
      user: { id: 'user-a' },
      activeSpaceId: 'space-a',
      personalSpaceId: 'space-a',
      memberships: [{ space_id: 'space-a', slug: 'space-a', permission: 'write' as const }],
    }),
  }
}

async function runProject(
  args: string[],
  flags: Record<string, string | boolean> = {},
  requireSpaceMembership: (space: string) => Promise<unknown> = async () => {},
) {
  const present = new Set(Object.keys(flags))
  const out: string[] = []
  await projectCommand(
    args[1] ?? 'list',
    args,
    {
      has: (name) => present.has(name),
      flag: (name) => {
        const value = flags[name]
        return typeof value === 'string' ? value : undefined
      },
    },
    {
      log: (...parts: unknown[]) => out.push(parts.join(' ')),
      cwd: () => process.cwd(),
    },
    { requireSpaceMembership },
  )
  return out.join('\n')
}

let priorRecordApiUrl: string | undefined
beforeAll(() => {
  priorRecordApiUrl = process.env.BOTTEGA_RECORD_API_URL
  process.env.BOTTEGA_RECORD_API_URL = 'https://record-api.example.test'
})
afterAll(() => {
  if (priorRecordApiUrl === undefined) delete process.env.BOTTEGA_RECORD_API_URL
  else process.env.BOTTEGA_RECORD_API_URL = priorRecordApiUrl
})

describe(`${PLATFORM_SLUG} project retire`, () => {
  test('list omits retired rows unless --retired', async () => {
    upsertProject({ recordId: newRecordId(), name: 'listed-live', path: '/w/listed-live' })
    upsertProject({ recordId: newRecordId(), name: 'listed-retired', path: '/w/listed-retired' })
    expect(retireProject('listed-retired')).toBe('retired')
    const live = await runProject(['project', 'list'])
    expect(live).toContain('listed-live')
    expect(live).not.toContain('listed-retired')
    const retired = await runProject(['project', 'list'], { retired: true })
    expect(retired).toContain('listed-retired')
    expect(retired).toContain('retired')
    expect(retired).not.toContain('listed-live')
    const json = JSON.parse(
      await runProject(['project', 'list'], { json: true, retired: true }),
    ) as {
      name: string
      retired_at?: string
    }[]
    expect(json.some((row) => row.name === 'listed-retired' && row.retired_at)).toBe(true)
  })

  test('retire --undo clears the stamp', async () => {
    installRecordApiClient(createProjectRecordApiClient())
    upsertProject({
      recordId: newRecordId(),
      name: 'undo-me',
      path: '/w/undo-me',
      settings: { space: 'space-a' },
    })
    expect(await runProject(['project', 'retire', 'undo-me'])).toBe('retired undo-me')
    expect(projectByName('undo-me')).toBeNull()
    expect(await runProject(['project', 'retire', 'undo-me'])).toBe('already retired undo-me')
    expect(await runProject(['project', 'retire', 'undo-me'], { undo: true })).toBe(
      'un-retired undo-me',
    )
    expect(projectByName('undo-me')?.retiredAt).toBeNull()
  })

  test('re-adding a retired name prints un-retired', async () => {
    installRecordApiClient({
      ...createProjectRecordApiClient(),
      whoami: async () => ({
        user: { id: 'user-a' },
        activeSpaceId: 'space-a',
        personalSpaceId: 'space-a',
        memberships: [{ space_id: 'space-a', slug: 'space-a', permission: 'write' }],
      }),
    })
    const path = mkdtempSync(join(tmpdir(), 'orch-unretire-'))
    upsertProject({ recordId: newRecordId(), name: 'readded', path })
    expect(retireProject('readded')).toBe('retired')
    expect(projects().some((project) => project.name === 'readded')).toBe(false)
    const out = await runProject(['project', 'add', path], {
      name: 'readded',
      space: 'space-a',
    })
    expect(out).toContain('un-retired readded')
    expect(projectByName('readded')?.path).toBe(path)
  })
})

test('project purge reports hosted and orchestrator counts before register removal', async () => {
  const recordId = newRecordId()
  upsertProject({
    recordId,
    name: 'purge-me',
    path: '/w/purge-me',
    settings: { space: 'space-a' },
  })
  const calls: unknown[] = []
  installRecordApiClient({
    ...createProjectRecordApiClient(),
    purgeProject: async (...args: unknown[]) => {
      calls.push(args)
      return {
        nothingToRemove: false,
        tables: [
          { table: 'hub_task', count: 2 },
          { table: 'project', count: 1 },
        ],
      }
    },
  })
  expect(await runProject(['project', 'purge', 'purge-me'], { confirm: 'purge-me' })).toBe(
    'removed\thub_task\t2\nremoved\tproject\t1',
  )
  expect(calls).toEqual([[recordId, 'purge-me', { destinationSpaceId: 'space-a' }]])
  expect(projectByName('purge-me')).not.toBeNull()
})

test('project purge removes referencing local rows and leaves the register for the final part', async () => {
  const recordId = newRecordId()
  const messageId = newRecordId()
  const siblingRecordId = newRecordId()
  const siblingMessageId = newRecordId()
  upsertProject({
    recordId,
    name: 'purge-local-reference',
    path: '/w/purge-local-reference',
    settings: { space: 'space-a' },
  })
  upsertProject({
    recordId: siblingRecordId,
    name: 'purge-local-sibling',
    path: '/w/purge-local-sibling',
    settings: { space: 'space-a' },
  })
  db()
    .query(
      `INSERT INTO board_message
     (record_id,number,kind,author_kind,audience,title,body,ack_required,expires_at,created_at,
      author_project_record_id)
     VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM board_message),'notice','operator',
      'architects','purge proof','proof',0,'2099-01-01T00:00:00.000Z',
      '2026-11-11T00:00:00.000Z',?)`,
    )
    .run(messageId, recordId)
  db()
    .query(
      `INSERT INTO board_message
     (record_id,number,kind,author_kind,audience,title,body,ack_required,expires_at,created_at,
      author_project_record_id)
     VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM board_message),'notice','operator',
      'architects','sibling proof','proof',0,'2099-01-01T00:00:00.000Z',
      '2026-11-11T00:00:00.000Z',?)`,
    )
    .run(siblingMessageId, siblingRecordId)
  installRecordApiClient({
    ...createProjectRecordApiClient(),
    purgeProject: async () => ({
      nothingToRemove: false,
      tables: [{ table: 'project', count: 1 }],
    }),
  })
  expect(
    await runProject(['project', 'purge', 'purge-local-reference'], {
      confirm: 'purge-local-reference',
    }),
  ).toContain('removed\tboard_message\t1')
  expect(projectByName('purge-local-reference')).not.toBeNull()
  expect(db().query('SELECT 1 FROM board_message WHERE record_id=?').get(messageId)).toBeNull()
  expect(
    db().query('SELECT 1 FROM board_message WHERE record_id=?').get(siblingMessageId),
  ).not.toBeNull()
})

test('project purge proceeds locally when no hosted project is visible', async () => {
  const recordId = newRecordId()
  upsertProject({
    recordId,
    name: 'purge-not-visible',
    path: '/w/purge-not-visible',
    settings: { space: 'space-a' },
  })
  installRecordApiClient({
    ...createProjectRecordApiClient(),
    purgeProject: async () => ({ nothingToRemove: true, tables: [] }),
  })
  expect(
    await runProject(['project', 'purge', 'purge-not-visible'], {
      confirm: 'purge-not-visible',
    }),
  ).toBe(
    `the hosted record held nothing for purge-not-visible (${recordId}); proceeding with this machine's local stores`,
  )
  expect(projectByName('purge-not-visible')).not.toBeNull()
})

test('hosted failure leaves the local register unchanged', async () => {
  installRecordApiClient({
    ...createProjectRecordApiClient(),
    whoami: async () => ({
      user: { id: 'user-a' },
      activeSpaceId: 'space-a',
      personalSpaceId: 'space-a',
      memberships: [{ space_id: 'space-a', slug: 'space-a', permission: 'write' }],
    }),
    upsertProject: async () => {
      throw new Error(`record API 503\ncleared by: ${PLATFORM_SLUG} record doctor`)
    },
  })
  const path = mkdtempSync(join(tmpdir(), 'orch-hosted-fail-'))
  await expect(
    runProject(['project', 'add', path], { name: 'hosted-fail', space: 'space-a' }),
  ).rejects.toThrow(`cleared by: ${PLATFORM_SLUG} record doctor`)
  expect(projectByName('hosted-fail')).toBeNull()
})

test('project add refuses a name hosted in another space and leaves the register unchanged', async () => {
  const writes: string[] = []
  installRecordApiClient({
    ...createProjectRecordApiClient(),
    whoami: async () => ({
      user: { id: 'user-a' },
      activeSpaceId: 'space-a',
      personalSpaceId: 'space-a',
      memberships: [
        { space_id: 'space-a', slug: 'alpha', permission: 'write' },
        { space_id: 'space-b', slug: 'beta', permission: 'write' },
      ],
    }),
    listProjects: async (destination) =>
      destination?.destinationSpaceId === 'space-b'
        ? [
            {
              id: newRecordId(),
              name: 'elsewhere-project',
              spaceId: 'space-b',
              spaceName: 'Beta',
              keyPrefixes: ['DEV'],
              stack: 'hosted-stack',
              managedContext: false,
              landingBranch: null,
              color: null,
              colorDark: null,
              canon: true,
              settings: { keyPrefixes: ['DEV'] },
              retiredAt: null,
            },
          ]
        : [],
    upsertProject: async (input) => {
      writes.push(input.name)
      return { id: input.id, name: input.name }
    },
  })
  const path = mkdtempSync(join(tmpdir(), 'orch-elsewhere-project-'))
  const before = projects().map((project) => project.name)
  await expect(
    runProject(['project', 'add', path], { name: 'elsewhere-project', space: 'alpha' }),
  ).rejects.toThrow('hosted in record space beta, not in the requested space alpha')
  expect(writes).toEqual([])
  expect(projects().map((project) => project.name)).toEqual(before)
  expect(projectByName('elsewhere-project')).toBeNull()
})

test('the GitHub credential of an unregistered project resolves from its declared space', async () => {
  installRecordApiClient(createProjectRecordApiClient())
  const candidate = {
    name: 'visibility-candidate',
    recordId: null,
    settings: { visibility: 'public' as const, space: 'space-a' },
  }
  expect(projectByName(candidate.name)).toBeNull()
  expect(runtimeConfigInputForTarget(candidate)).toEqual({ space: 'space-a' })
  // The lookup may still fail later (no keychain in tests); it must not fail
  // by looking the candidate up by name in the register.
  const failure = await projectVisibilityLookup('acme/visibility-candidate', candidate).then(
    () => '',
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  )
  expect(failure).not.toContain('no project visibility-candidate')
})

test('the GitHub credential of a registered project still resolves by name', () => {
  upsertProject({ recordId: newRecordId(), name: 'credential-registered', path: '/w/cr' })
  expect(
    runtimeConfigInputForTarget({
      name: 'credential-registered',
      settings: { space: 'space-a' },
    }),
  ).toEqual({ project: 'credential-registered' })
})

test('project add adopts a matching hosted project without writing it', async () => {
  const hostedId = newRecordId()
  const writes: string[] = []
  installRecordApiClient({
    ...createProjectRecordApiClient(),
    whoami: async () => ({
      user: { id: 'user-a' },
      activeSpaceId: 'space-a',
      personalSpaceId: 'space-a',
      memberships: [
        { space_id: 'space-a', slug: 'alpha', permission: 'write' },
        { space_id: 'space-b', slug: 'beta', permission: 'write' },
      ],
    }),
    listProjects: async (destination) =>
      destination?.destinationSpaceId === 'space-b'
        ? [
            {
              id: hostedId,
              name: 'adopted-project',
              spaceId: 'space-b',
              spaceName: 'Beta',
              keyPrefixes: ['DEV'],
              stack: 'hosted-stack',
              managedContext: false,
              landingBranch: null,
              color: null,
              colorDark: null,
              canon: true,
              settings: { keyPrefixes: ['DEV'] },
              retiredAt: null,
            },
          ]
        : [],
    upsertProject: async (input) => {
      writes.push(input.name)
      return { id: input.id, name: input.name }
    },
  })
  const path = mkdtempSync(join(tmpdir(), 'orch-adopt-project-'))
  const output = await runProject(['project', 'add', path], {
    name: 'adopted-project',
    settings: JSON.stringify({ checks: { spelling: true } }),
  })
  expect(output).toContain('adopted adopted-project from record space beta')
  expect(writes).toEqual([])
  expect(projectByName('adopted-project')).toMatchObject({
    recordId: hostedId,
    stack: 'hosted-stack',
    settings: {
      keyPrefixes: ['DEV'],
      checks: { spelling: true },
      space: 'beta',
    },
  })
})

test('project add records a GitHub origin when the hosted project has no repository', async () => {
  const { client, writes } = projectFixtures.recordApiWithHostedProject(
    createProjectRecordApiClient(),
    projectFixtures.hostedGitProjectFixture(newRecordId(), 'origin-recorded-project'),
  )
  installRecordApiClient(client)
  const path = mkdtempSync(join(tmpdir(), 'orch-origin-recorded-'))
  projectFixtures.initializeGitHubRepository(path, 'acme/origin-recorded')

  await runProject(['project', 'add', path], {
    name: 'origin-recorded-project',
    space: 'space-a',
  })

  expect(writes).toHaveLength(1)
  expect(writes[0]?.settings.repository).toBe('acme/origin-recorded')
})

test('project add pulls the hosted project space catalogues before lens validation', async () => {
  const local = db()
  const targetSpace = newRecordId()
  const otherSpace = newRecordId()
  const hostedId = newRecordId()
  const lensId = newRecordId()
  local.query('DELETE FROM lens WHERE space_id IS NOT NULL').run()
  applyLensCatalogueRow(local, 'lens', {
    id: newRecordId(),
    spaceId: otherSpace,
    key: 'other-space-only',
    title: 'Other space lens',
    question: 'What belongs elsewhere?',
    excludes: 'The target space.',
    slots: '{"type":"object","properties":{},"additionalProperties":false}',
    version: 1,
    enabled: true,
    requiresExecution: false,
  })
  installRecordApiClient({
    ...createProjectRecordApiClient(),
    whoami: async () => ({
      user: { id: 'user-a' },
      activeSpaceId: otherSpace,
      personalSpaceId: otherSpace,
      memberships: [
        { space_id: otherSpace, slug: 'other', permission: 'write' },
        { space_id: targetSpace, slug: 'target', permission: 'write' },
      ],
    }),
    listProjects: async (destination) =>
      destination?.destinationSpaceId === targetSpace
        ? [
            {
              id: hostedId,
              name: 'catalogue-adoption',
              spaceId: targetSpace,
              spaceName: 'Target',
              keyPrefixes: ['CAT'],
              stack: 'typescript',
              managedContext: false,
              landingBranch: null,
              color: null,
              colorDark: null,
              canon: true,
              settings: {
                keyPrefixes: ['CAT'],
                review: { lenses: [{ lens: 'target-lens' }] },
              },
              retiredAt: null,
            },
          ]
        : [],
    async listLensCatalogue(table, _query, destination) {
      if (table !== 'lens' || destination?.destinationSpaceId !== targetSpace)
        return { items: [], nextCursor: null }
      return {
        items: [
          {
            id: lensId,
            spaceId: targetSpace,
            key: 'target-lens',
            title: 'Target lens',
            question: 'Does this fit the target?',
            excludes: 'Other spaces.',
            slots: '{"type":"object","properties":{},"additionalProperties":false}',
            version: 1,
            enabled: true,
            requiresExecution: false,
            updatedAt: '2026-10-19T12:00:00.000Z',
          },
        ],
        nextCursor: null,
      }
    },
  })
  const path = mkdtempSync(join(tmpdir(), 'orch-catalogue-adopt-'))

  await expect(
    runProject(['project', 'add', path], { name: 'catalogue-adoption' }),
  ).resolves.toContain('adopted catalogue-adoption from record space target')
  expect(projectByName('catalogue-adoption')?.recordId).toBe(hostedId)
  expect(effectiveProjectSpace(db(), 'catalogue-adoption')).toBe(targetSpace)
})

test('an unbound store with a configured record pulls catalogues and adds a project', async () => {
  const local = db()
  const directSpace = newRecordId()
  const targetSpace = newRecordId()
  const catalogueIds = new Map([
    [directSpace, newRecordId()],
    [targetSpace, newRecordId()],
  ])
  expect(readRecordInstallBinding(local).bound).toBe(false)
  installRecordApiClient({
    ...createProjectRecordApiClient(),
    whoami: async () => ({
      user: { id: 'user-a' },
      activeSpaceId: targetSpace,
      personalSpaceId: targetSpace,
      memberships: [{ space_id: targetSpace, slug: 'target', permission: 'write' }],
    }),
    listWorkflowCatalogue: async (table, _query, destination) => ({
      items:
        table === 'step_catalogue'
          ? [
              {
                id: catalogueIds.get(destination!.destinationSpaceId!)!,
                spaceId: destination!.destinationSpaceId,
                slug: 'shared',
                generation: 1,
                createdAt: '2026-11-22T12:00:00.000Z',
                updatedAt: '2026-11-22T12:00:00.000Z',
              },
            ]
          : [],
      nextCursor: null,
    }),
  })

  await pullRecordCataloguesForSpace(local, directSpace)
  const path = mkdtempSync(join(tmpdir(), 'orch-unbound-hosted-add-'))
  const output = await runProject(['project', 'add', path], {
    name: 'unbound-hosted-add',
    space: 'target',
  })
  expect(output).toContain('registered unbound-hosted-add')
  expect(projectByName('unbound-hosted-add')?.path).toBe(path)
})

test('project add refuses a failed catalogue pull with the named stream', async () => {
  const targetSpace = newRecordId()
  installRecordApiClient({
    ...createProjectRecordApiClient(),
    whoami: async () => ({
      user: { id: 'user-a' },
      activeSpaceId: targetSpace,
      personalSpaceId: targetSpace,
      memberships: [{ space_id: targetSpace, slug: 'target', permission: 'write' }],
    }),
    listProjects: async () => [],
    listWorkflowCatalogue: async () => {
      throw new Error('workflow endpoint unavailable')
    },
  })
  const path = mkdtempSync(join(tmpdir(), 'orch-catalogue-fail-'))

  await expect(
    runProject(['project', 'add', path], { name: 'catalogue-fail', space: 'target' }),
  ).rejects.toThrow(
    `failed to pull workflow catalogue for record space target: workflow endpoint unavailable`,
  )
  expect(projectByName('catalogue-fail')).toBeNull()
})

test('project add never mints when the hosted project list is unreachable', async () => {
  let writes = 0
  installRecordApiClient({
    ...createProjectRecordApiClient(),
    whoami: async () => ({
      user: { id: 'user-a' },
      activeSpaceId: 'space-a',
      personalSpaceId: 'space-a',
      memberships: [{ space_id: 'space-a', slug: 'alpha', permission: 'write' }],
    }),
    listProjects: async () => {
      throw new Error('record API unreachable')
    },
    upsertProject: async (input) => {
      writes += 1
      return { id: input.id, name: input.name }
    },
  })
  const path = mkdtempSync(join(tmpdir(), 'orch-adopt-unreachable-'))
  await expect(
    runProject(['project', 'add', path], { name: 'unreachable-project' }),
  ).rejects.toThrow('record API unreachable')
  expect(writes).toBe(0)
  expect(projectByName('unreachable-project')).toBeNull()
})

test('hosted rename failure leaves hosted and local unchanged', async () => {
  upsertProject({
    recordId: newRecordId(),
    name: 'rename-src',
    path: '/w/rename-src',
    settings: { space: 'space-a' },
  })
  const hosted: string[] = []
  installRecordApiClient({
    ...createProjectRecordApiClient(),
    upsertProject: async (input) => {
      hosted.push(input.name)
      throw new Error(`record API 503\ncleared by: ${PLATFORM_SLUG} record doctor`)
    },
    renameSubject: async () => {
      throw new Error('must not chain a second hosted rename')
    },
  })
  await expect(
    runProject(['project', 'set', 'rename-src'], { name: 'rename-dst' }),
  ).rejects.toThrow(`cleared by: ${PLATFORM_SLUG} record doctor`)
  expect(hosted).toEqual(['rename-dst'])
  expect(projectByName('rename-src')?.path).toBe('/w/rename-src')
  expect(projectByName('rename-dst')).toBeNull()
})

test('local rename collision makes no hosted call', async () => {
  upsertProject({
    recordId: newRecordId(),
    name: 'taken-src',
    path: '/w/taken-src',
    settings: { space: 'space-a' },
  })
  upsertProject({ recordId: newRecordId(), name: 'taken-dst', path: '/w/taken-dst' })
  let hosted = 0
  installRecordApiClient({
    ...createProjectRecordApiClient(),
    upsertProject: async (input) => {
      hosted += 1
      return { id: input.id!, name: input.name }
    },
    renameSubject: async () => {
      throw new Error('must not chain a second hosted rename')
    },
  })
  await expect(runProject(['project', 'set', 'taken-src'], { name: 'taken-dst' })).rejects.toThrow(
    'project "taken-dst" already exists',
  )
  expect(hosted).toBe(0)
  expect(projectByName('taken-src')?.path).toBe('/w/taken-src')
  expect(projectByName('taken-dst')?.path).toBe('/w/taken-dst')
})

test('empty rename target makes no hosted call', async () => {
  upsertProject({
    recordId: newRecordId(),
    name: 'empty-src',
    path: '/w/empty-src',
    settings: { space: 'space-a' },
  })
  let hosted = 0
  installRecordApiClient({
    ...createProjectRecordApiClient(),
    upsertProject: async (input) => {
      hosted += 1
      return { id: input.id!, name: input.name }
    },
  })
  await expect(runProject(['project', 'set', 'empty-src'], { name: '   ' })).rejects.toThrow(
    'project --name must be non-empty',
  )
  expect(hosted).toBe(0)
  expect(projectByName('empty-src')?.path).toBe('/w/empty-src')
})

test('project set validates review lenses against the project space catalogue', async () => {
  const activeSpace = newRecordId()
  const projectSpace = newRecordId()
  installRecordApiClient({
    ...createProjectRecordApiClient(),
    whoami: async () => ({
      user: { id: 'user-a' },
      activeSpaceId: activeSpace,
      personalSpaceId: activeSpace,
      memberships: [
        { space_id: activeSpace, slug: 'active', permission: 'write' },
        { space_id: projectSpace, slug: 'project', permission: 'write' },
      ],
    }),
  })
  rememberActiveRecordSpace(db(), activeSpace)
  for (const [spaceId, key, enabled] of [
    [activeSpace, 'set-active-only', true],
    [projectSpace, 'set-project-only', true],
    [projectSpace, 'set-project-disabled', false],
  ] as const) {
    applyLensCatalogueRow(db(), 'lens', {
      id: newRecordId(),
      spaceId,
      key,
      title: key,
      question: 'Does this pass?',
      excludes: 'Nothing.',
      slots: '{"type":"object","properties":{},"additionalProperties":false}',
      version: 1,
      enabled,
      requiresExecution: false,
    })
  }
  upsertProject({
    recordId: newRecordId(),
    name: 'project-lenses',
    path: '/w/project-lenses',
    settings: { space: 'project' },
  })
  rememberProjectSpace(db(), 'project-lenses', projectSpace)

  await expect(
    runProject(['project', 'set', 'project-lenses'], {
      settings: JSON.stringify({ review: { lenses: [{ lens: 'set-project-only' }] } }),
    }),
  ).resolves.toBe('updated project-lenses\n               added review')
  await expect(
    runProject(['project', 'set', 'project-lenses'], {
      settings: JSON.stringify({ review: { lenses: [{ lens: 'set-active-only' }] } }),
    }),
  ).rejects.toThrow(
    `unknown or disabled lens "set-active-only"; choose an enabled lens in record space "${projectSpace}"`,
  )
  await expect(
    runProject(['project', 'set', 'project-lenses'], {
      settings: JSON.stringify({ review: { lenses: [{ lens: 'set-project-disabled' }] } }),
    }),
  ).rejects.toThrow(
    `unknown or disabled lens "set-project-disabled"; choose an enabled lens in record space "${projectSpace}"`,
  )
})

test('project set reports setting effects without values and reports a no-op', async () => {
  installRecordApiClient(createProjectRecordApiClient())
  upsertProject({
    recordId: newRecordId(),
    name: 'settings-effect',
    path: '/w/settings-effect',
    settings: {
      checks: { spelling: true, attribution: true },
      color: 'secret-reference',
      space: 'space-a',
    },
  })

  expect(
    await runProject(['project', 'set', 'settings-effect'], {
      settings: JSON.stringify({
        checks: { spelling: false, attribution: null },
        color: null,
        colorDark: 'another-secret-reference',
      }),
    }),
  ).toBe(
    'updated settings-effect\n' +
      '               added colorDark\n' +
      '               changed checks.spelling\n' +
      '               removed checks.attribution\n' +
      '               removed color',
  )

  expect(
    await runProject(['project', 'set', 'settings-effect'], {
      settings: JSON.stringify({ checks: { spelling: false } }),
    }),
  ).toBe('updated settings-effect\n               settings unchanged')
})

test('project set keeps a stored key this binary does not know', async () => {
  installRecordApiClient(createProjectRecordApiClient())
  const newerRiskPath = {
    pattern: '^hub/web/',
    tier: 3,
    reason: 'dashboard',
    firm: true,
    weight: 2,
  }
  const storedSettings = {
    review: { lenses: [], risk: { paths: [newerRiskPath], unlisted: 0 } },
  } as unknown as Project['settings']
  upsertProject({
    recordId: newRecordId(),
    name: 'settings-newer-binary',
    path: '/w/settings-newer-binary',
    settings: storedSettings,
  })

  const listed = JSON.parse(await runProject(['project', 'list'], { json: true })) as {
    name: string
    problems: string[]
  }[]
  expect(listed.find((row) => row.name === 'settings-newer-binary')?.problems).toEqual([
    `project settings-newer-binary has no declared record space; run \`${PLATFORM_SLUG} project set settings-newer-binary --space <slug>\``,
  ])

  upsertProject({
    recordId: projectByName('settings-newer-binary')!.recordId,
    name: 'settings-newer-binary',
    path: '/w/settings-newer-binary',
    settings: { ...storedSettings, space: 'space-a' },
  })

  await runProject(['project', 'set', 'settings-newer-binary'], {
    settings: JSON.stringify({ checks: { spelling: true } }),
  })
  expect(projectByName('settings-newer-binary')?.settings).toMatchObject({
    checks: { spelling: true },
    review: { risk: { paths: [newerRiskPath] } },
  })

  await expect(
    runProject(['project', 'set', 'settings-newer-binary'], {
      settings: JSON.stringify({ review: { risk: { paths: [newerRiskPath] } } }),
    }),
  ).rejects.toThrow('review.risk.paths.0: Unrecognized key: "weight"')
  expect(projectByName('settings-newer-binary')?.settings).toMatchObject({
    review: { risk: { paths: [newerRiskPath] } },
  })
})

test('project set keeps a check name and a tracker verb this binary does not know', async () => {
  installRecordApiClient(createProjectRecordApiClient())
  const storedSettings = {
    checks: { spelling: true, brandNewCheck: true },
    tracker: { protocol: 'cursor-mcp', actions: { search: 'task_list', newVerb: 'tool' } },
  } as unknown as Project['settings']
  upsertProject({
    recordId: newRecordId(),
    name: 'settings-newer-names',
    path: '/w/settings-newer-names',
    settings: storedSettings,
  })

  const listed = JSON.parse(await runProject(['project', 'list'], { json: true })) as {
    name: string
    problems: string[]
  }[]
  expect(listed.find((row) => row.name === 'settings-newer-names')?.problems).toEqual([
    `project settings-newer-names has no declared record space; run \`${PLATFORM_SLUG} project set settings-newer-names --space <slug>\``,
  ])

  upsertProject({
    recordId: projectByName('settings-newer-names')!.recordId,
    name: 'settings-newer-names',
    path: '/w/settings-newer-names',
    settings: { ...storedSettings, space: 'space-a' },
  })

  await runProject(['project', 'set', 'settings-newer-names'], {
    settings: JSON.stringify({ gate: 'bun run check' }),
  })
  expect(projectByName('settings-newer-names')?.settings).toMatchObject({
    gate: 'bun run check',
    checks: { spelling: true, brandNewCheck: true },
    tracker: { actions: { search: 'task_list', newVerb: 'tool' } },
  })

  await expect(
    runProject(['project', 'set', 'settings-newer-names'], {
      settings: JSON.stringify({ checks: { brandNewCheck: true } }),
    }),
  ).rejects.toThrow('checks.brandNewCheck is not a recognized check')
  await expect(
    runProject(['project', 'set', 'settings-newer-names'], {
      settings: JSON.stringify({ tracker: { actions: { newVerb: 'tool' } } }),
    }),
  ).rejects.toThrow('tracker.actions: Unrecognized key: "newVerb"')
  expect(projectByName('settings-newer-names')?.settings).toMatchObject({
    gate: 'bun run check',
    checks: { spelling: true, brandNewCheck: true },
    tracker: { actions: { search: 'task_list', newVerb: 'tool' } },
  })
})

test('project set refuses non-object settings without changing stored settings', async () => {
  installRecordApiClient(createProjectRecordApiClient())
  upsertProject({
    recordId: newRecordId(),
    name: 'settings-object',
    path: '/w/settings-object',
    settings: { color: 'blue' },
  })

  await expect(
    runProject(['project', 'set', 'settings-object'], { settings: '[7,8]' }),
  ).rejects.toThrow('--settings must be a JSON object, for example {"trunk":"main"}')
  expect(projectByName('settings-object')?.settings).toEqual({ color: 'blue' })
})

test('project set reports the stored autonomy ship-to key', async () => {
  installRecordApiClient(createProjectRecordApiClient())
  upsertProject({
    recordId: newRecordId(),
    name: 'settings-autonomy',
    path: '/w/settings-autonomy',
    settings: { autonomy: { preset: 'manual' }, space: 'space-a' },
  })

  expect(
    await runProject(['project', 'set', 'settings-autonomy'], {
      settings: JSON.stringify({ autonomy: { shipTo: 'trunk' } }),
    }),
  ).toBe('updated settings-autonomy\n               added autonomy.ship-to')
  expect(projectByName('settings-autonomy')?.settings).toEqual({
    autonomy: { preset: 'manual', 'ship-to': 'trunk' },
    space: 'space-a',
  })
})

test('project set with --json emits only the existing project JSON', async () => {
  installRecordApiClient(createProjectRecordApiClient())
  upsertProject({
    recordId: newRecordId(),
    name: 'settings-json',
    path: '/w/settings-json',
    settings: { checks: { spelling: true }, space: 'space-a' },
  })

  const output = await runProject(['project', 'set', 'settings-json'], {
    settings: JSON.stringify({ checks: { spelling: false } }),
    json: true,
  })
  expect(JSON.parse(output)).toMatchObject({
    name: 'settings-json',
    settings: { checks: { spelling: false } },
  })
  expect(output).not.toContain('changed checks.spelling')
})

test('rename writes hosted once and updates the local name and release ledger', async () => {
  upsertProject({
    recordId: newRecordId(),
    name: 'once-src',
    path: '/w/once-src',
    settings: { space: 'space-a' },
  })
  writableDb()
    .query(
      `INSERT INTO release_ledger
       (record_id,project,rung,candidate_commit,rollback,actor,started_at)
       VALUES (?,'once-src','production','candidate-sha',0,'operator','2026-10-12T00:00:00.000Z')`,
    )
    .run(newRecordId())
  const hosted: Array<{ name: string }> = []
  installRecordApiClient({
    ...createProjectRecordApiClient(),
    upsertProject: async (input) => {
      hosted.push({ name: input.name })
      return { id: input.id!, name: input.name }
    },
    renameSubject: async () => {
      throw new Error('must not chain a second hosted rename')
    },
  })
  expect(await runProject(['project', 'set', 'once-src'], { name: 'once-dst' })).toBe(
    'updated once-dst',
  )
  expect(hosted).toEqual([{ name: 'once-dst' }])
  expect(readRecordInstallBinding(db()).bound).toBe(true)
  expect(projectByName('once-src')).toBeNull()
  expect(projectByName('once-dst')?.path).toBe('/w/once-src')
  expect(writableDb().query('SELECT project FROM release_ledger').get()).toEqual({
    project: 'once-dst',
  })
})

test('project push writes every registered project to the hosted record', async () => {
  const names: string[] = []
  const destinations = new Map<string, string | undefined>()
  installRecordApiClient({
    ...createProjectRecordApiClient(),
    whoami: async () => ({
      user: { id: 'user-a' },
      activeSpaceId: 'space-active',
      personalSpaceId: 'space-active',
      memberships: [
        { space_id: 'space-active', slug: 'active', permission: 'write' },
        { space_id: 'space-other', slug: 'other', permission: 'write' },
      ],
    }),
    upsertProject: async (input, destination) => {
      names.push(input.name)
      destinations.set(input.name, destination?.destinationSpaceId)
      return { id: input.id!, name: input.name }
    },
  })
  upsertProject({
    recordId: newRecordId(),
    name: 'push-live',
    path: '/w/push-live',
    settings: { space: 'active' },
  })
  upsertProject({
    recordId: newRecordId(),
    name: 'push-retired',
    path: '/w/push-retired',
    settings: { space: 'other' },
  })
  expect(retireProject('push-retired')).toBe('retired')
  const out = await runProject(['project', 'push'])
  expect(names).toContain('push-live')
  expect(names).toContain('push-retired')
  expect(destinations.get('push-live')).toBe('space-active')
  expect(destinations.get('push-retired')).toBe('space-other')
  expect(out).toBe(`pushed ${names.length} project${names.length === 1 ? '' : 's'}`)
})

test('project push continues past space conflicts and reports every refusal with its remedy', async () => {
  const attempted: string[] = []
  installRecordApiClient({
    ...createProjectRecordApiClient(),
    whoami: async () => ({
      user: { id: 'user-a' },
      activeSpaceId: 'space-request',
      personalSpaceId: 'space-request',
      memberships: [{ space_id: 'space-request', slug: 'request', permission: 'write' }],
    }),
    upsertProject: async (input, destination) => {
      attempted.push(input.name)
      if (input.name === 'aaa-push-refused')
        throw new RecordProjectSpaceConflictError({
          projectId: input.id,
          projectName: input.name,
          spaceId: destination?.destinationSpaceId ?? 'missing',
        })
      return { id: input.id, name: input.name }
    },
  })
  upsertProject({
    recordId: newRecordId(),
    name: 'aaa-push-refused',
    path: '/w/aaa-push-refused',
    settings: { space: 'request' },
  })
  upsertProject({
    recordId: newRecordId(),
    name: 'zzz-push-after',
    path: '/w/zzz-push-after',
    settings: { space: 'request' },
  })

  let message = ''
  try {
    await runProject(['project', 'push'])
  } catch (error) {
    message = error instanceof Error ? error.message : String(error)
  }

  expect(attempted.indexOf('zzz-push-after')).toBeGreaterThan(attempted.indexOf('aaa-push-refused'))
  expect(message).toContain('cannot be written to request space request')
  expect(message).toContain(
    `${PLATFORM_SLUG} project set aaa-push-refused --settings '{"space":"<owning-space-slug>"}'`,
  )
  expect(message).toContain(`${PLATFORM_SLUG} record space switch <slug>`)
  expect(message).not.toContain('record doctor')
})

test('project push stops at a read-only project refusal without adding the doctor remedy', async () => {
  const attempted: string[] = []
  const edgeResponseBody = {
    error: 'record space space-read membership is read-only',
    remedy: 'A space owner or admin can change the membership permission.',
  }
  installRecordApiClient({
    ...createProjectRecordApiClient(),
    whoami: async () => ({
      user: { id: 'user-a' },
      activeSpaceId: 'space-read',
      personalSpaceId: 'space-read',
      memberships: [{ space_id: 'space-read', slug: 'read', permission: 'write' }],
    }),
    upsertProject: async (input) => {
      attempted.push(input.name)
      if (input.name === 'aab-push-read-only')
        throw new RecordApiRequestError(edgeResponseBody.error, 'refused', 403)
      return { id: input.id, name: input.name }
    },
  })
  upsertProject({
    recordId: newRecordId(),
    name: 'aab-push-read-only',
    path: '/w/aab-push-read-only',
    settings: { space: 'read' },
  })
  upsertProject({
    recordId: newRecordId(),
    name: 'zzzz-push-after-403',
    path: '/w/after-403',
    settings: { space: 'read' },
  })

  let rejection: unknown
  try {
    await runProject(['project', 'push'])
  } catch (error) {
    rejection = error
  }
  expect(attempted).toContain('aab-push-read-only')
  expect(attempted).not.toContain('zzzz-push-after-403')
  expect(rejection).toBeInstanceOf(Error)
  expect((rejection as Error).message).toContain(edgeResponseBody.error)
  expect((rejection as Error).message).not.toContain('record doctor')
})

test('fill absent settings refuses a stale snapshot without changing any field', async () => {
  upsertProject({
    recordId: newRecordId(),
    name: 'setup-stale',
    path: '/w/setup-stale',
    settings: { trunk: 'written-elsewhere' },
  })
  await expect(
    fillAbsentProjectSettings({
      name: 'setup-stale',
      fill: {
        stack: 'node',
        settings: {
          trunk: 'main',
          tracker: { kind: 'hub', protocol: 'hub' },
        },
      },
    }),
  ).rejects.toThrow('trunk for setup-stale: field is no longer absent')
  expect(projectByName('setup-stale')).toMatchObject({
    stack: null,
    settings: { trunk: 'written-elsewhere' },
  })
  expect(projectByName('setup-stale')?.settings.tracker).toBeUndefined()
})
