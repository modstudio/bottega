import { expect, test } from 'bun:test'
import { commandSpaces, withRequestedSpace } from '../../../shared/command-space.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { projectCommand } from './project-commands.ts'
import { projectByName, upsertProject } from './projects.ts'

const home = '01990000-0000-7000-8000-000000000250'
const team = '01990000-0000-7000-8000-000000000251'

test('project commands check or filter the non-active space before accessing project data', async () => {
  const prefix = newRecordId()
  const owner = `owner-${prefix}`
  const local = `local-${prefix}`
  const other = `other-${prefix}`
  for (const [name, space] of [
    [owner, 'home'],
    [local, 'team'],
    [other, 'home'],
  ] as const)
    upsertProject({ recordId: newRecordId(), name, path: `/fixture/${name}`, settings: { space } })

  const fixture = createMemoryRecordApiClient()
  const identity = await fixture.whoami()
  const calls: string[] = []
  const lines: string[] = []
  const writes: string[] = []
  let membershipReads = 0
  const originalUrl = process.env.BOTTEGA_RECORD_API_URL
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  installRecordApiClient({
    ...fixture,
    async whoami() {
      membershipReads++
      return {
        ...identity,
        activeSpaceId: home,
        memberships: [
          { space_id: home, slug: 'home', permission: 'write' },
          { space_id: team, slug: 'team', permission: 'write' },
        ],
      }
    },
    async listProjects(destination) {
      calls.push(destination?.destinationSpaceId ?? '')
      return []
    },
    async upsertProject(input, destination) {
      writes.push(`${input.name}:${destination?.destinationSpaceId}`)
      return { id: input.id, name: input.name }
    },
  })
  const run = (verb: string, space?: string, hosted = false) => {
    lines.length = 0
    return withRequestedSpace(space, () =>
      projectCommand(
        verb,
        ['project', verb, owner],
        {
          has: (name) => name === 'json' || (name === 'hosted' && hosted),
          flag: (name) => (name === 'confirm' ? owner : undefined),
        },
        { log: (line) => lines.push(String(line)), cwd: () => '/' },
        { requireSpaceMembership: async () => {} },
      ),
    )
  }
  const cases: Record<string, () => Promise<void>> = {
    list: async () => {
      await run('list')
      expect(membershipReads).toBe(0)
      expect(JSON.parse(lines[0]!).map((row: { name: string }) => row.name)).toContain(owner)
      await run('list', 'team')
      expect(JSON.parse(lines[0]!).map((row: { name: string }) => row.name)).toEqual([local])
      await run('list', 'team', true)
      expect(calls).toEqual([team])
      calls.length = 0
    },
    push: async () => {
      await run('push', 'team')
      expect(writes).toEqual([`${local}:${team}`])
      writes.length = 0
    },
  }
  for (const verb of ['relink', 'remove', 'retire', 'purge', 'select-profile', 'migrate-create']) {
    cases[verb] = async () => {
      await expect(run(verb, 'team'), verb).rejects.toThrow('retry with --space home')
      expect(projectByName(owner)?.settings.space).toBe('home')
      expect(writes).toEqual([])
      expect(calls).toEqual([])
    }
  }
  try {
    const verbs = Object.entries(commandSpaces)
      .filter(([path, declaration]) => path.startsWith('project ') && declaration === 'owner')
      .map(([path]) => path.slice('project '.length))
    expect(verbs.toSorted()).toEqual(Object.keys(cases).toSorted())
    for (const verb of ['list', ...verbs.filter((verb) => verb !== 'list')]) await cases[verb]!()
  } finally {
    installRecordApiClient(null)
    if (originalUrl === undefined) delete process.env.BOTTEGA_RECORD_API_URL
    else process.env.BOTTEGA_RECORD_API_URL = originalUrl
  }
})
