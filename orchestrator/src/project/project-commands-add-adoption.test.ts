import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withRequestedSpace } from '../../../shared/command-space.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { defaultGitHubCredentialResolver } from '../config/github-token.ts'
import { runtimeConfigInputForTarget } from '../config-store/runtime.ts'
import { projectCommand } from './project-commands.ts'
import { projectByName, projects, upsertProject } from './projects.ts'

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

async function runProject(args: string[], flags: Record<string, string | boolean> = {}) {
  const present = new Set(Object.keys(flags))
  await withRequestedSpace(typeof flags.space === 'string' ? flags.space : undefined, () =>
    projectCommand(
      args[1] ?? 'list',
      args,
      {
        has: (name) => present.has(name),
        flag: (name) => {
          const value = flags[name]
          return typeof value === 'string' ? value : undefined
        },
      },
      { log: () => undefined, cwd: () => process.cwd() },
      { requireSpaceMembership: async () => {} },
    ),
  )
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

  await runProject(['project', 'add', path], { name: 'elsewhere-project', space: 'beta' })
  expect(projectByName('elsewhere-project')?.settings.space).toBe('beta')
  expect(writes).toEqual([])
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
  const reads: unknown[] = []
  const resolve = defaultGitHubCredentialResolver(async (path, input) => {
    reads.push([path, input])
    return { state: 'absent' }
  })
  await expect(resolve('github/token', candidate)).resolves.toEqual({ state: 'absent' })
  expect(reads).toEqual([['github/token', { space: 'space-a' }]])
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
