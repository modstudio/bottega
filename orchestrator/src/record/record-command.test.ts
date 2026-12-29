import { Database } from 'bun:sqlite'
import { describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SQL } from 'bun'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { withRequestedSpace } from '../../../shared/command-space.ts'
import { CONFIG_HOME_ENV } from '../../../shared/config-directory.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { closeDatabaseForFixture, DB_PATH, registerOpenHooks } from '../database/db.ts'
import {
  recordAuditSecretsCommand,
  recordMigrateCommand,
  recordOutboxShowCommand,
  recordPublicDocListCommand,
  recordSpaceAccessListCommand,
  recordSpaceDeleteCommand,
  recordSpaceHiddenCommand,
  recordSpaceIntakeBlocksCommand,
  recordSpaceIntakeShowCommand,
  recordSpaceMemberRemoveCommand,
  recordSpaceMoveProjectCommand,
  renderPublicDocDesignationList,
} from './record-command.ts'
import { recordMigrateService } from './record-migrate-service.ts'
import * as publicDocs from './record-public-doc-designation.ts'
import { recordTunnelUnconfiguredRemedy } from './record-tunnel-error.ts'

const project = {
  id: 1,
  recordId: '01990000-0000-7000-8000-000000001214',
  name: 'alpha',
  path: '/tmp/alpha',
  stack: null,
  canon: true,
  retiredAt: null,
  settings: { space: 'source' },
}

test('record outbox show refuses an unknown row with the listing remedy', () => {
  using database = new Database(':memory:')
  database.exec(`CREATE TABLE outbox (
    id INTEGER PRIMARY KEY, kind TEXT NOT NULL, record_id TEXT NOT NULL, row_id TEXT NOT NULL,
    payload TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, synced_at TEXT,
    quarantined_at TEXT, quarantine_reason TEXT, retired_at TEXT
  )`)
  expect(() => recordOutboxShowCommand(8, { log: () => {} }, database)).toThrow(
    `orchestrator outbox row 8 does not exist; run \`${PLATFORM_SLUG} record outbox\``,
  )
})

function memberRemovalClient(configAccess: boolean, events: string[]) {
  const client = createMemoryRecordApiClient()
  client.whoami = async () => ({
    user: { id: 'user-a', email: 'owner@example.test' },
    activeSpaceId: 'space-a',
    personalSpaceId: null,
    memberships: [
      {
        space_id: 'space-a',
        name: 'Alpha',
        slug: 'alpha',
        role: 'owner',
        permission: 'write',
      },
    ],
  })
  client.listConfigAccess = async (destinationSpaceId) => {
    expect(destinationSpaceId).toBe('space-a')
    return {
      items: [
        {
          email: 'member@example.test',
          role: 'member',
          permission: 'write',
          configAccess,
        },
      ],
    }
  }
  client.withdrawConfigAccess = async (email, destinationSpaceId) => {
    events.push(`withdraw:${email}:${destinationSpaceId}`)
    return {
      revokedMachineKeyIds: ['machine-a'],
      readableSecretKeys: ['DEVELOPMENT_TOKEN'],
    }
  }
  client.removeMember = async ({ email, organizationId }) => {
    events.push(`remove:${email}:${organizationId}`)
  }
  return client
}

describe('record space member remove command', () => {
  test('withdraws config access before removal and prints the withdrawal report', async () => {
    const events: string[] = []
    const output: string[] = []
    installRecordApiClient(memberRemovalClient(true, events))
    try {
      await recordSpaceMemberRemoveCommand('member@example.test', 'alpha', {
        log: (value) => output.push(value),
      })
    } finally {
      installRecordApiClient(createMemoryRecordApiClient())
    }

    expect(events).toEqual([
      'withdraw:member@example.test:space-a',
      'remove:member@example.test:space-a',
    ])
    expect(output).toEqual([
      'revoked machine\tmachine-a',
      'replace development key\tDEVELOPMENT_TOKEN',
      `withdrew config access from member@example.test; replace the listed development keys because ${PLATFORM_SLUG} cannot replace them`,
      'removed member@example.test from alpha',
    ])
  })

  test('skips withdrawal without config access and still removes the member', async () => {
    const events: string[] = []
    const output: string[] = []
    installRecordApiClient(memberRemovalClient(false, events))
    try {
      await recordSpaceMemberRemoveCommand('member@example.test', 'alpha', {
        log: (value) => output.push(value),
      })
    } finally {
      installRecordApiClient(createMemoryRecordApiClient())
    }

    expect(events).toEqual(['remove:member@example.test:space-a'])
    expect(output).toEqual(['removed member@example.test from alpha'])
  })

  test('prints the withdrawal confirmation without a replace clause when no keys are readable', async () => {
    const events: string[] = []
    const output: string[] = []
    const client = memberRemovalClient(true, events)
    client.withdrawConfigAccess = async (email, destinationSpaceId) => {
      events.push(`withdraw:${email}:${destinationSpaceId}`)
      return { revokedMachineKeyIds: [], readableSecretKeys: [] }
    }
    installRecordApiClient(client)
    try {
      await recordSpaceMemberRemoveCommand('member@example.test', 'alpha', {
        log: (value) => output.push(value),
      })
    } finally {
      installRecordApiClient(createMemoryRecordApiClient())
    }

    expect(output).toEqual([
      'withdrew config access from member@example.test',
      'removed member@example.test from alpha',
    ])
  })
})

test('record migrate names the unconfigured tunnel remedy for connection failures', async () => {
  const configHome = mkdtempSync(join(tmpdir(), 'record-migrate-command-'))
  const previousConfigHome = process.env[CONFIG_HOME_ENV]
  const previousMigrateUrl = process.env.BOTTEGA_RECORD_MIGRATE_URL
  process.env[CONFIG_HOME_ENV] = configHome
  process.env.BOTTEGA_RECORD_MIGRATE_URL = 'postgres://record.invalid/database'
  try {
    await expect(
      recordMigrateCommand(
        { log: () => {} },
        {
          appliedMigrationCount: async () => 0,
          migrateFolder: async () => {
            throw new Error('Failed to connect')
          },
          migrationCount: () => 0,
          ensureBuiltIns: async () => ({ inserted: 0, alreadyPresent: 0 }),
        },
      ),
    ).rejects.toThrow(
      `Failed to connect\nrecord tunnel is unconfigured; ${recordTunnelUnconfiguredRemedy(process.platform)}`,
    )
  } finally {
    if (previousConfigHome === undefined) delete process.env[CONFIG_HOME_ENV]
    else process.env[CONFIG_HOME_ENV] = previousConfigHome
    if (previousMigrateUrl === undefined) delete process.env.BOTTEGA_RECORD_MIGRATE_URL
    else process.env.BOTTEGA_RECORD_MIGRATE_URL = previousMigrateUrl
    rmSync(configHome, { recursive: true, force: true })
  }
})

test('record migrate service uses the candidate folder and backfills built-ins after migration', async () => {
  const events: string[] = []
  const output: string[] = []
  const candidateFolder = '/fixture/candidate/shared/record/migrations'
  const applied = [0, 2]

  await recordMigrateService(
    'postgres://fixture.invalid/database',
    { log: (line) => output.push(line) },
    candidateFolder,
    {
      appliedMigrationCount: async () => applied.shift() ?? 2,
      migrateFolder: async (_url, notice, folder) => {
        events.push(`migrate:${folder}`)
        if (!notice) throw new Error('migration notice sink was not provided')
        notice('migration notice')
      },
      migrationCount: (folder) => {
        events.push(`count:${folder}`)
        return 2
      },
      ensureBuiltIns: async () => {
        events.push('built-ins')
        return { inserted: 3, alreadyPresent: 4 }
      },
    },
  )

  expect(events).toEqual([`migrate:${candidateFolder}`, `count:${candidateFolder}`, 'built-ins'])
  expect(output).toEqual([
    'migration notice',
    'record migrations applied before 0; after 2; shipped 2',
    'space built-ins inserted 3; already present 4',
  ])
})

test('record migrate service refuses a mismatch before built-in backfill', async () => {
  let builtIns = 0
  await expect(
    recordMigrateService(
      'postgres://fixture.invalid/database',
      { log: () => {} },
      '/fixture/candidate/shared/record/migrations',
      {
        appliedMigrationCount: async () => 1,
        migrateFolder: async () => {},
        migrationCount: () => 2,
        ensureBuiltIns: async () => {
          builtIns += 1
          return { inserted: 0, alreadyPresent: 0 }
        },
      },
    ),
  ).rejects.toThrow(
    'record migration confirmation failed: applied 1; shipped 2; resolve the schema mismatch before deploying',
  )
  expect(builtIns).toBe(0)
})

test('break: omitting unresolved rows makes list hide an existing public designation', () => {
  const rows = [
    {
      space_id: 'space-a',
      project_id: 'project-a',
      space_slug: 'alpha',
      project_name: 'one',
      resolvable: true,
    },
    {
      space_id: 'space-b',
      project_id: 'project-b',
      space_slug: null,
      project_name: null,
      resolvable: false,
    },
  ]
  expect(renderPublicDocDesignationList(rows, false)).toEqual([
    'alpha\tone\tspace-a\tproject-a',
    '-\t-\tspace-b\tproject-b\tunresolvable',
  ])
  expect(JSON.parse(renderPublicDocDesignationList(rows, true)[0]!)).toEqual(rows)
  expect(renderPublicDocDesignationList([], false)).toEqual(['no project is designated'])
  expect(renderPublicDocDesignationList([], true)).toEqual(['[]'])
})

describe('record space move-project command', () => {
  test('dry run reports every considered table and does not rewrite the register', async () => {
    const output: string[] = []
    let registerWrites = 0
    await recordSpaceMoveProjectCommand(
      'alpha',
      'destination',
      { dryRun: false },
      { log: (value) => output.push(value) },
      {
        recordUrl: () => 'postgres://fixture',
        findProject: () => project,
        moveProject: async () => ({
          destinationSlug: 'destination',
          total: 2,
          rows: [
            { tableName: 'run', reachedBy: 'project_id', rowCount: 2, moved: false },
            {
              tableName: 'hub_day',
              reachedBy: 'space-and-day aggregate; no project attribution',
              rowCount: 0,
              moved: false,
            },
          ],
        }),
        setProjectSpace: () => {
          registerWrites++
        },
      },
    )
    expect(registerWrites).toBe(0)
    expect(output).toEqual([
      'run\t2\tnot moved\tproject_id',
      'hub_day\t0\tnot moved\tspace-and-day aggregate; no project attribution',
      'dry run: 2 rows would move; rerun with --confirm 2',
    ])
  })

  test('confirmed move updates the declaration after hosted rows move', async () => {
    const events: string[] = []
    await recordSpaceMoveProjectCommand(
      'alpha',
      'destination',
      { dryRun: false, confirm: 1 },
      { log: (value) => events.push(value) },
      {
        recordUrl: () => 'postgres://fixture',
        findProject: () => project,
        moveProject: async () => {
          events.push('hosted')
          return {
            destinationSlug: 'destination',
            total: 1,
            rows: [{ tableName: 'project', reachedBy: 'project.id', rowCount: 1, moved: true }],
          }
        },
        setProjectSpace: (_name, space) => events.push(`register:${space}`),
      },
    )
    expect(events.slice(0, 2)).toEqual(['hosted', 'project\t1\tmoved\tproject.id'])
    expect(events[2]).toBe('register:destination')
    expect(events.at(-1)).toContain('local hosted-row caches were not rewritten')
  })
})

describe('record audit-secrets command', () => {
  test('default open does not enter writable-open hooks', async () => {
    closeDatabaseForFixture()
    const keeper = new Database(DB_PATH)
    keeper.exec('PRAGMA journal_mode = WAL; BEGIN IMMEDIATE; COMMIT;')
    let entered = 0
    const restore = registerOpenHooks({
      afterWritableOpen: [
        () => {
          entered += 1
        },
      ],
      afterInitialize: [
        () => {
          entered += 1
        },
      ],
    })
    try {
      const output: string[] = []
      await recordAuditSecretsCommand(
        { json: true, ids: false },
        { log: (value) => output.push(value) },
      )
      expect(entered).toBe(0)
      expect(JSON.parse(output.join(''))).toEqual({ counts: [], releasedSkipped: 0 })
    } finally {
      restore()
      keeper.close()
    }
  })
})

test('record space reads use the typed non-active space and delete refuses its mismatch', async () => {
  const client = memberRemovalClient(true, [])
  const whoami = client.whoami
  client.whoami = async () => {
    const current = await whoami()
    return {
      ...current,
      memberships: [
        ...current.memberships,
        {
          space_id: 'space-b',
          name: 'Beta',
          slug: 'beta',
          role: 'owner',
          permission: 'write',
        },
      ],
    }
  }
  const reads: [string, string | undefined][] = []
  client.listConfigAccess = async (spaceId) => {
    reads.push(['access list', spaceId])
    return {
      items: [
        { email: 'beta@example.test', role: 'member', permission: 'write', configAccess: true },
      ],
    }
  }
  client.showOutsideIntake = async (destination) => {
    reads.push(['intake show', destination?.destinationSpaceId])
    return { intake: null }
  }
  client.listOutsideBlocks = async (destination) => {
    reads.push(['intake blocks', destination?.destinationSpaceId])
    return { blocks: [] }
  }
  client.listHidden = async (destination) => {
    reads.push(['hidden', destination?.destinationSpaceId])
    return { hidden: [] }
  }
  const tx = async (sql: TemplateStringsArray, ...values: string[]) => {
    if (sql.join('?').includes('FROM public_doc_space')) {
      expect(sql.join('?')).toContain('WHERE space_id=?::uuid')
      reads.push(['public-doc list', values[0]])
    }
    return []
  }
  const listPublicDocProjects = publicDocs.listPublicDocProjects
  const openOwner = () =>
    ({ begin: (run: (query: typeof tx) => unknown) => run(tx) }) as unknown as SQL
  const listDesignations = spyOn(publicDocs, 'listPublicDocProjects').mockImplementation((input) =>
    listPublicDocProjects(input, { currentUserId: async () => 'user-a', openOwner }),
  )
  const urls = ['BOTTEGA_RECORD_URL', 'BOTTEGA_RECORD_MIGRATE_URL'] as const
  const priorUrls = urls.map((key) => [key, process.env[key]] as const)
  for (const key of urls) process.env[key] = 'postgres://record.example.test'
  installRecordApiClient(client)
  const output: string[] = []
  const presentation = { log: (line: string) => output.push(line) }
  try {
    const cases: [string, () => Promise<void>][] = [
      ['access list', () => recordSpaceAccessListCommand(presentation)],
      ['intake show', () => recordSpaceIntakeShowCommand(presentation)],
      ['intake blocks', () => recordSpaceIntakeBlocksCommand({ json: true }, presentation)],
      ['hidden', () => recordSpaceHiddenCommand(presentation)],
      ['public-doc list', () => recordPublicDocListCommand({ json: true }, presentation)],
    ]
    for (const [name, read] of cases) {
      await withRequestedSpace('beta', read)
      expect(reads.splice(0)).toEqual([[name, 'space-b']])
    }
    expect(output).toEqual([
      'beta@example.test\tmember\twrite\tconfig',
      'no outside intake project',
      '[]',
      '[]',
    ])
    await expect(
      withRequestedSpace('beta', () => recordSpaceDeleteCommand('alpha', 'alpha', presentation)),
    ).rejects.toThrow('the owner belongs to space alpha; retry with --space alpha')
    expect(output).toHaveLength(4)
  } finally {
    listDesignations.mockRestore()
    for (const [key, value] of priorUrls) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    installRecordApiClient(createMemoryRecordApiClient())
  }
})
