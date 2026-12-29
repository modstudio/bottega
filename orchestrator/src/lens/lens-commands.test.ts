import { expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { withRequestedSpace } from '../../../shared/command-space.ts'
import { gitToplevel } from '../../../shared/git.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { run } from '../cli/program.ts'
import { registerLensCommands } from '../commands/lens.ts'
import { db } from '../database/db.ts'
import { projectAt, upsertProject } from '../project/projects.ts'
import { rememberProjectSpace } from '../project-space-cache.ts'
import {
  listLensesCommand,
  listProfilesCommand,
  setProfileCommand,
  showProfileCommand,
} from './lens-commands.ts'

const slots = JSON.stringify({
  type: 'object',
  properties: { looks_for: { type: 'string' } },
  additionalProperties: false,
})

function setCommand(title: string, requiresExecution: boolean): string[] {
  return [
    'lens',
    'set',
    'command-fixture',
    '--title',
    title,
    '--question',
    'What should be checked?',
    '--excludes',
    'Unrelated concerns.',
    '--slots',
    slots,
    '--enabled',
    'true',
    '--requires-execution',
    String(requiresExecution),
    '--reason',
    'command test',
    '--json',
  ]
}

test('review lens preserves the unknown-verb refusal and exit status', async () => {
  const errors: string[] = []
  const error = spyOn(console, 'error').mockImplementation((value) => errors.push(String(value)))
  try {
    expect(await run(['lens', 'bogus'])).toBe(1)
  } finally {
    error.mockRestore()
  }
  expect(errors).toEqual([`unknown: ${PLATFORM_SLUG} review lens. Try list | show | set | profile`])
})

test('lens set adds and changes a lens including requires-execution', async () => {
  const output: string[] = []
  const presentation = { log: (value: string) => output.push(value) }
  for (const argv of [setCommand('First title', false), setCommand('Changed title', true)]) {
    const program = new Command().exitOverride()
    registerLensCommands(program, presentation)
    await program.parseAsync(['node', 'orch', ...argv])
  }

  expect(JSON.parse(output[0]!)).toMatchObject({
    id: 'command-fixture',
    title: 'First title',
    requires_execution: false,
  })
  expect(JSON.parse(output[1]!)).toMatchObject({
    id: 'command-fixture',
    title: 'Changed title',
    version: 2,
    requires_execution: true,
  })
})

test('profile show reads the named project space', async () => {
  const space = newRecordId()
  const project = `profile-show-${newRecordId()}`
  upsertProject({ recordId: newRecordId(), name: project, path: `/tmp/${project}`, settings: {} })
  db()
    .query(
      `INSERT INTO lens (record_id,space_id,id,title,question,excludes,slots,version,enabled,requires_execution)
       SELECT ?,?,id,title,question,excludes,slots,version,enabled,requires_execution
       FROM lens WHERE id='correctness' AND space_id IS NULL`,
    )
    .run(newRecordId(), space)
  db()
    .query(
      `INSERT INTO lens_profile (record_id,space_id,lens_record_id,axis,name,version,current_version_id,body,enabled)
       VALUES (?,?,(SELECT record_id FROM lens WHERE id='correctness' AND space_id=?),'framework','project-show',1,?,?,1)`,
    )
    .run(
      newRecordId(),
      space,
      space,
      newRecordId(),
      '{"framework_guidance":"Project show.","commands":"bun test"}',
    )
  rememberProjectSpace(db(), project, space)

  const output: string[] = []
  const program = new Command().exitOverride()
  registerLensCommands(program, { log: (value) => output.push(value) })
  await program.parseAsync([
    'node',
    'orch',
    'lens',
    'profile',
    'show',
    'correctness',
    '--axis',
    'framework',
    '--name',
    'project-show',
    '--project',
    project,
    '--json',
  ])

  expect(JSON.parse(output[0]!)).toMatchObject({
    lens_id: 'correctness',
    name: 'project-show',
    space_id: space,
  })
})

test('profile set refuses a missing owner before any hosted call', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lens-profile-owner-edge-'))
  let hostedCalls = 0
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  installRecordApiClient({
    ...createMemoryRecordApiClient(),
    async whoami() {
      hostedCalls += 1
      throw new Error('lens profile owner refusal reached the hosted record')
    },
  })
  try {
    await expect(
      setProfileCommand(
        [
          'lens',
          'profile',
          'set',
          'correctness',
          '--axis',
          'framework',
          '--name',
          'owner-edge',
          '--body',
          '{"framework_guidance":"Fixture.","commands":"bun test"}',
          '--enabled',
          'true',
          '--reason',
          'owner edge test',
        ],
        () => {},
        root,
      ),
    ).rejects.toThrow(
      'lens profile set writes to a record space and names none; pass --space <slug>, or --project <name>',
    )
    expect(hostedCalls).toBe(0)
  } finally {
    delete process.env.BOTTEGA_RECORD_API_URL
    installRecordApiClient(null)
    rmSync(root, { recursive: true, force: true })
  }
})

test('typed lens and profile commands use an uncached space from another project', async () => {
  const client = createMemoryRecordApiClient()
  const active = newRecordId()
  const other = newRecordId()
  const project = 'lens-read-owner'
  const cwd = gitToplevel(process.cwd())!
  const at = '2026-10-18T12:00:00.000Z'
  const body = '{"looks_for":"A hosted profile"}'
  const lens = {
    id: newRecordId(),
    spaceId: other,
    key: 'live-lens',
    title: 'Live lens',
    question: 'What changed?',
    excludes: 'Unrelated changes.',
    slots,
    version: 1,
    enabled: true,
    requiresExecution: false,
    updatedAt: at,
  }
  const profile = {
    id: newRecordId(),
    lensId: lens.id,
    spaceId: other,
    axis: 'framework' as const,
    name: 'fixture',
    version: 1,
    currentVersionId: newRecordId(),
    body,
    enabled: true,
    updatedAt: at,
  }
  upsertProject({
    recordId: newRecordId(),
    name: project,
    path: cwd,
    settings: { space: 'active' },
  })
  expect(projectAt(cwd)?.name).toBe(project)
  let reads = 0
  let writes = 0
  const priorUrl = process.env.BOTTEGA_RECORD_API_URL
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
    async listLensCatalogue(table, _query, destination) {
      reads++
      expect(destination?.destinationSpaceId).toBe(other)
      return {
        items: table === 'lens' ? [lens] : table === 'lens_profile' ? [profile] : [],
        nextCursor: null,
      }
    },
    async upsertLensProfile(input, destination) {
      writes++
      expect(destination.destinationSpaceId).toBe(other)
      expect(input).toMatchObject({
        lensKey: 'live-lens',
        name: 'new-profile',
        expectedVersion: null,
      })
      return { profile: { ...profile, id: newRecordId(), name: input.name }, revision: null }
    },
  })
  const output: unknown[] = []
  const emit = (value: unknown) => output.push(value)
  const profileCommands = [
    [listProfilesCommand, ['lens', 'profile', 'list', 'live-lens']],
    [
      showProfileCommand,
      ['lens', 'profile', 'show', 'live-lens', '--axis', 'framework', '--name', 'fixture'],
    ],
    [
      setProfileCommand,
      [
        'lens',
        'profile',
        'set',
        'live-lens',
        '--axis',
        'framework',
        '--name',
        'new-profile',
        '--enabled',
        'true',
        '--body',
        body,
        '--reason',
        'fixture',
      ],
    ],
  ] as const
  try {
    const local = db()
    const before = local.serialize()
    await withRequestedSpace('other', async () => {
      for (const [run, argv] of profileCommands)
        await expect(run([...argv, '--project', project], emit, cwd)).rejects.toThrow(
          'retry with --space active',
        )
      expect(reads).toBe(0)
      expect(writes).toBe(0)
      expect(local.serialize()).toEqual(before)
      expect(output).toEqual([])
      await listLensesCommand(emit)
      for (const [run, argv] of profileCommands) await run([...argv], emit, cwd)
    })
    expect(output).toMatchObject([
      [{ id: 'live-lens', title: 'Live lens' }],
      [{ name: 'fixture', space_id: other }],
      { name: 'fixture', space_id: other },
      { name: 'new-profile', space_id: other },
    ])
    expect(writes).toBe(1)
    expect(local.query('SELECT 1 FROM lens_profile WHERE space_id=?').get(active)).toBeNull()
  } finally {
    if (priorUrl === undefined) delete process.env.BOTTEGA_RECORD_API_URL
    else process.env.BOTTEGA_RECORD_API_URL = priorUrl
    installRecordApiClient(null)
  }
})
