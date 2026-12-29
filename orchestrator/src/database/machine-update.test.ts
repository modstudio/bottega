import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PLATFORM_NAME, PLATFORM_SLUG } from '../../../shared/brand.ts'
import { CONFIG_HOME_ENV } from '../../../shared/config-directory.ts'
import { DIST_MANIFEST, INSTALL_HOME_ENV, installRoot } from '../../../shared/install-root.ts'
import { readMachineFileValue } from '../../../shared/machine-config.ts'
import { HUB_DATABASE_ENV } from '../../../shared/state-directory.ts'
import { withMachineUpdateLock } from '../../../shared/update-lock.ts'
import { useFixtureInstallationRoot } from '../../test/fixtures/installation-root.ts'
import { dir } from '../../test/fixtures/store.ts'
import { acquireRunLease, removeFreeRunLease } from '../run/run-lease.ts'
import { DB_PATH, db } from './db.ts'
import {
  machineUpdateCommand as lockedMachineUpdateCommand,
  machineUpdateCommandUnderLock as runMachineUpdateCommand,
} from './machine-update.ts'
import {
  clearMachineUpdateIntent,
  localStoreJournalPositions,
  machineUpdateIntentPath,
  writeMachineUpdateIntent,
} from './machine-update-intent.ts'
import { setMigrationDrain } from './migration-drain.ts'
import { migrationDrain } from './migration-drain-state.ts'
import { ORCHESTRATOR_MIGRATION_JOURNAL_SOURCE } from './migration-journal-sources.ts'
import { migrationWindow } from './migration-window-state.ts'
import { migrationJournal } from './migrations.ts'
import { fixtureProjectRecordId } from './test-database.fixture.ts'

useFixtureInstallationRoot()

type UpdateDependencies = NonNullable<Parameters<typeof runMachineUpdateCommand>[1]>
type PostUpdateHandoffInput = Parameters<NonNullable<UpdateDependencies['handoffPostUpdate']>>[0]

function holdBackLastNonAdditiveMigration(database: ReturnType<typeof db>) {
  const journal = migrationJournal()
  const pendingIndex = journal.findLastIndex((entry) => entry.compatibility !== 'additive')
  const pending = journal[pendingIndex]!
  const held = journal.slice(pendingIndex).map((entry) => ({
    entry,
    applied: database
      .query<{ hash: string; created_at: number; version: string | null }, [number]>(
        'SELECT hash,created_at,version FROM orch_migrations WHERE created_at=?',
      )
      .get(entry.when)!,
  }))
  for (const { entry } of held) {
    database.query('DELETE FROM orch_migrations WHERE created_at=?').run(entry.when)
  }
  return {
    pending,
    restore() {
      for (const { applied } of held) {
        database
          .query('INSERT OR REPLACE INTO orch_migrations(hash,created_at,version) VALUES (?,?,?)')
          .run(applied.hash, applied.created_at, applied.version)
      }
    },
  }
}

function incomingAdditiveMigration() {
  const journal = migrationJournal()
  const pending = {
    idx: journal.length,
    when: journal.at(-1)!.when + 1,
    tag: 'incoming_test_migration',
    compatibility: 'additive' as const,
  }
  return {
    pending,
    journal: [...journal, pending],
    restore() {},
  }
}

function holdBackLastAdditiveMigration(database: ReturnType<typeof db>) {
  const journal = migrationJournal()
  const pendingIndex = journal.findLastIndex((entry) => entry.compatibility === 'additive')
  const held = journal.slice(pendingIndex, pendingIndex + 1).map((entry) => ({
    entry,
    applied: database
      .query<{ hash: string; created_at: number; version: string | null }, [number]>(
        'SELECT hash,created_at,version FROM orch_migrations WHERE created_at=?',
      )
      .get(entry.when)!,
  }))
  expect(held.length).toBeGreaterThan(0)
  expect(held.every(({ entry }) => entry.compatibility === 'additive')).toBe(true)
  for (const { entry } of held)
    database.query('DELETE FROM orch_migrations WHERE created_at=?').run(entry.when)
  return {
    pending: held[0]!.entry,
    journal,
    restore() {
      for (const { applied } of held)
        database
          .query('INSERT OR REPLACE INTO orch_migrations(hash,created_at,version) VALUES (?,?,?)')
          .run(applied.hash, applied.created_at, applied.version)
    },
  }
}

const NO_POST_UPDATE = {
  handoffPostUpdate: () => {},
}

function machineUpdateCommand(
  presentation: Parameters<typeof runMachineUpdateCommand>[0],
  deps: Parameters<typeof runMachineUpdateCommand>[1] = {},
  requestedVersion?: string,
) {
  return runMachineUpdateCommand(presentation, deps, requestedVersion)
}

function successfulMachineUpdateDeps(migrate: () => void = () => {}) {
  return {
    cwd: dir,
    callerCwd: dir,
    authorityRefusal: () => null,
    project: () => ({
      name: 'migration-update-fixture',
      path: dir,
      settings: { trunk: 'main' },
    }),
    git: (_cwd: string, args: string[]) => {
      if (args[0] === 'branch') return 'main'
      if (args[0] === 'show') return JSON.stringify({ entries: migrationJournal() })
      return args[0] === 'rev-parse' ? 'current-before' : ''
    },
    migrate,
    ...NO_POST_UPDATE,
  }
}

test('machine update migrates the retired env file and machine key', async () => {
  const root = mkdtempSync(join(tmpdir(), 'machine-update-retired-config.'))
  const config = join(root, 'config')
  const envFile = join(config, `${PLATFORM_SLUG}.env`)
  const machineFile = join(config, 'machine.toml')
  const previousConfigHome = process.env[CONFIG_HOME_ENV]
  try {
    mkdirSync(config)
    writeFileSync(envFile, 'BOTTEGA_RECORD_API_URL=https://record.example.test\n')
    writeFileSync(machineFile, '[refusal]\nbypass-default = true\n')
    process.env[CONFIG_HOME_ENV] = config

    await machineUpdateCommand({ log: () => {} }, successfulMachineUpdateDeps())

    expect(existsSync(envFile)).toBeFalse()
    expect(readMachineFileValue('record.api_url', { [CONFIG_HOME_ENV]: config })).toBe(
      'https://record.example.test',
    )
    expect(readFileSync(machineFile, 'utf8')).not.toContain('bypass-default')
  } finally {
    if (previousConfigHome === undefined) delete process.env[CONFIG_HOME_ENV]
    else process.env[CONFIG_HOME_ENV] = previousConfigHome
    rmSync(root, { recursive: true, force: true })
  }
})

test("machine update clears a dead holder's marker before deciding", async () => {
  setMigrationDrain(db(), '0155_rebuild', 'draining', {
    pid: 4_200_000,
    startTime: 'old birth',
  })
  const gitCalls: string[][] = []
  let migrated = false
  await machineUpdateCommand(
    { log: () => {} },
    {
      cwd: dir,
      authorityRefusal: () => null,
      project: () => ({ name: 'migration-update-fixture', path: dir, settings: { trunk: 'main' } }),
      git: (_cwd, args) => {
        gitCalls.push(args)
        if (args[0] === 'branch') return 'main'
        return args[0] === 'show' ? JSON.stringify({ entries: migrationJournal() }) : ''
      },
      migrate: () => {
        migrated = true
      },
      ...NO_POST_UPDATE,
    },
  )
  expect(migrationDrain(db())).toBeNull()
  expect(migrated).toBe(true)
  expect(existsSync(machineUpdateIntentPath(process.env))).toBeFalse()
  expect(gitCalls.map((args) => (args.includes('pull') ? 'pull' : args[0])).join(' ')).toBe(
    'branch fetch show rev-parse pull diff',
  )
})

test('machine update proceeds when the hub store is absent and records position zero', async () => {
  const previous = process.env[HUB_DATABASE_ENV]
  const absentHub = join(tmpdir(), `absent-hub-${randomUUID()}`, 'hub.db')
  process.env[HUB_DATABASE_ENV] = absentHub
  let migrated = false
  try {
    expect(localStoreJournalPositions()).toMatchObject({ hub: 0 })
    await machineUpdateCommand(
      { log: () => {} },
      {
        cwd: dir,
        authorityRefusal: () => null,
        project: () => ({
          name: 'migration-update-fixture',
          path: dir,
          settings: { trunk: 'main' },
        }),
        git: (_cwd, args) => {
          if (args[0] === 'branch') return 'main'
          if (args[0] === 'show') return JSON.stringify({ entries: migrationJournal() })
          return ''
        },
        migrate: () => {
          migrated = true
        },
        ...NO_POST_UPDATE,
      },
    )
    expect(migrated).toBeTrue()
  } finally {
    if (previous === undefined) delete process.env[HUB_DATABASE_ENV]
    else process.env[HUB_DATABASE_ENV] = previous
  }
})

test("machine update recovers a dead holder's intent before the new update", async () => {
  writeMachineUpdateIntent({
    before: localStoreJournalPositions()!,
    swapped: { kind: 'checkout', target: dir, priorCommit: 'abandoned-before' },
  })
  const gitCalls: string[][] = []
  try {
    await machineUpdateCommand(
      { log: () => {} },
      {
        cwd: dir,
        authorityRefusal: () => null,
        project: () => ({
          name: 'migration-update-fixture',
          path: dir,
          settings: { trunk: 'main' },
        }),
        git: (_cwd, args) => {
          gitCalls.push(args)
          if (args[0] === 'branch') return 'main'
          if (args[0] === 'show') return JSON.stringify({ entries: migrationJournal() })
          return args[0] === 'rev-parse' ? 'current-before' : ''
        },
        migrate: () => {},
        ...NO_POST_UPDATE,
      },
    )
  } finally {
    clearMachineUpdateIntent()
  }
  expect(gitCalls[0]).toEqual(['reset', '--keep', 'abandoned-before'])
})

test('machine update leaves an installed distribution binary when no prior binary was moved', async () => {
  const root = mkdtempSync(join(tmpdir(), 'machine-update-distribution.'))
  const installedBinary = join(root, PLATFORM_SLUG)
  const priorBinary = join(root, `.${PLATFORM_SLUG}-prior`)
  writeFileSync(installedBinary, 'installed')
  writeMachineUpdateIntent({
    before: localStoreJournalPositions()!,
    swapped: { kind: 'distribution', installedBinary, priorBinary },
  })
  try {
    await machineUpdateCommand({ log: () => {} }, successfulMachineUpdateDeps())
    expect(readFileSync(installedBinary, 'utf8')).toBe('installed')
    expect(existsSync(machineUpdateIntentPath(process.env))).toBeFalse()
  } finally {
    clearMachineUpdateIntent()
    rmSync(root, { recursive: true, force: true })
  }
})

test('machine update removes a stale prior distribution binary when keeping the update', async () => {
  const root = mkdtempSync(join(tmpdir(), 'machine-update-distribution.'))
  const installedBinary = join(root, PLATFORM_SLUG)
  const priorBinary = join(root, `.${PLATFORM_SLUG}-prior`)
  const positions = localStoreJournalPositions()!
  writeFileSync(installedBinary, 'installed')
  writeFileSync(priorBinary, 'prior')
  writeMachineUpdateIntent({
    before: { ...positions, hub: positions.hub + 1 },
    swapped: { kind: 'distribution', installedBinary, priorBinary },
  })
  try {
    await machineUpdateCommand({ log: () => {} }, successfulMachineUpdateDeps())
    expect(existsSync(priorBinary)).toBeFalse()
  } finally {
    clearMachineUpdateIntent()
    rmSync(root, { recursive: true, force: true })
  }
})

test('machine update restores main when migrate fails after the pull', async () => {
  const gitCalls: string[][] = []
  await expect(
    machineUpdateCommand(
      { log: () => {} },
      {
        cwd: dir,
        authorityRefusal: () => null,
        project: () => ({
          name: 'migration-update-fixture',
          path: dir,
          settings: { trunk: 'main' },
        }),
        git: (_cwd, args) => {
          gitCalls.push(args)
          if (args[0] === 'branch') return 'main'
          if (args[0] === 'show') return JSON.stringify({ entries: migrationJournal() })
          if (args[0] === 'rev-parse') return 'before-commit'
          return ''
        },
        migrate: () => {
          throw new Error('injected migration failure')
        },
      },
    ),
  ).rejects.toThrow(
    `migration failed: injected migration failure; main was restored to before-commit; rerun ${PLATFORM_SLUG} machine update`,
  )
  expect(gitCalls.slice(-4)).toEqual([
    ['rev-parse', 'HEAD'],
    ['-c', 'core.hooksPath=/dev/null', 'pull', '--ff-only', 'origin', 'main'],
    ['diff', '--name-only', 'before-commit..HEAD', '-z', '--'],
    ['reset', '--keep', 'before-commit'],
  ])
})

test('machine update names both failures and the manual remedy when restoring main fails', async () => {
  await expect(
    machineUpdateCommand(
      { log: () => {} },
      {
        cwd: dir,
        authorityRefusal: () => null,
        project: () => ({
          name: 'migration-update-fixture',
          path: dir,
          settings: { trunk: 'main' },
        }),
        git: (_cwd, args) => {
          if (args[0] === 'branch') return 'main'
          if (args[0] === 'show') return JSON.stringify({ entries: migrationJournal() })
          if (args[0] === 'rev-parse') return 'before-commit'
          if (args[0] === 'reset') throw new Error('injected restore failure')
          return ''
        },
        migrate: () => {
          throw new Error('injected migration failure')
        },
      },
    ),
  ).rejects.toThrow(
    `migration failed: injected migration failure; restoring main to before-commit failed: injected restore failure; manually run git -C ${dir} reset --keep before-commit, then ${PLATFORM_SLUG} machine update`,
  )
})

test('machine update leaves main pulled when migrate partly commits before failing', async () => {
  const held = holdBackLastAdditiveMigration(db())
  const gitCalls: string[][] = []
  try {
    await expect(
      machineUpdateCommand(
        { log: () => {} },
        {
          cwd: dir,
          authorityRefusal: () => null,
          project: () => ({
            name: 'migration-update-fixture',
            path: dir,
            settings: { trunk: 'main' },
          }),
          git: (_cwd, args) => {
            gitCalls.push(args)
            if (args[0] === 'branch') return 'main'
            if (args[0] === 'show') return JSON.stringify({ entries: held.journal })
            if (args[0] === 'rev-parse') return 'before-commit'
            return ''
          },
          migrate: () => {
            held.restore()
            throw new Error('injected migration failure after commit')
          },
        },
      ),
    ).rejects.toThrow(
      `migration failed: injected migration failure after commit; main was left at the pulled commit; the new state was kept because a store journal position moved; rerun ${PLATFORM_SLUG} machine update; the orchestrator journal position moved from ${held.pending.idx} to ${migrationJournal().length} in the incoming journal`,
    )
    expect(gitCalls.some((args) => args[0] === 'reset')).toBeFalse()
  } finally {
    held.restore()
  }
})

test('machine update leaves main pulled when the store position cannot be read after migrate fails', async () => {
  const gitCalls: string[][] = []
  const hiddenDatabase = `${DB_PATH}.unreadable-store-test`
  let databaseHidden = false
  try {
    await expect(
      machineUpdateCommand(
        { log: () => {} },
        {
          cwd: dir,
          authorityRefusal: () => null,
          project: () => ({
            name: 'migration-update-fixture',
            path: dir,
            settings: { trunk: 'main' },
          }),
          git: (_cwd, args) => {
            gitCalls.push(args)
            if (args[0] === 'branch') return 'main'
            if (args[0] === 'show') return JSON.stringify({ entries: migrationJournal() })
            if (args[0] === 'rev-parse') return 'before-commit'
            return ''
          },
          migrate: () => {
            renameSync(DB_PATH, hiddenDatabase)
            databaseHidden = true
            writeFileSync(DB_PATH, 'not a sqlite store')
            throw new Error('injected migration failure')
          },
        },
      ),
    ).rejects.toThrow(
      `migration failed: injected migration failure; main was left at the pulled commit; the store journal positions could not be read; leave the new state in place and rerun ${PLATFORM_SLUG} machine update`,
    )
    expect(gitCalls.some((args) => args[0] === 'reset')).toBeFalse()
  } finally {
    if (databaseHidden) {
      rmSync(DB_PATH, { force: true })
      renameSync(hiddenDatabase, DB_PATH)
    }
  }
})

test('an additive machine update marks only the store-open window around pull and migrate', async () => {
  const held = incomingAdditiveMigration()
  const phases: string[] = []
  try {
    await machineUpdateCommand(
      { log: () => {} },
      {
        cwd: dir,
        authorityRefusal: () => null,
        project: () => ({
          name: 'migration-update-fixture',
          path: dir,
          settings: { trunk: 'main' },
        }),
        git: (_cwd, args) => {
          if (args[0] === 'branch') return 'main'
          if (args[0] === 'show') return JSON.stringify({ entries: held.journal })
          if (args.includes('pull')) {
            expect(migrationWindow(db())?.migration).toBe(held.pending.tag)
            expect(migrationDrain(db())).toBeNull()
            phases.push('pull')
          }
          return ''
        },
        migrate: () => {
          expect(migrationWindow(db())?.migration).toBe(held.pending.tag)
          expect(migrationDrain(db())).toBeNull()
          phases.push('migrate')
        },
        ...NO_POST_UPDATE,
      },
    )
    expect(phases).toEqual(['pull', 'migrate'])
    expect(migrationWindow(db())).toBeNull()
    expect(migrationDrain(db())).toBeNull()
  } finally {
    held.restore()
  }
})

test('an additive machine update clears the store-open window when migrate throws', async () => {
  const held = incomingAdditiveMigration()
  try {
    await expect(
      machineUpdateCommand(
        { log: () => {} },
        {
          cwd: dir,
          authorityRefusal: () => null,
          project: () => ({
            name: 'migration-update-fixture',
            path: dir,
            settings: { trunk: 'main' },
          }),
          git: (_cwd, args) =>
            args[0] === 'branch'
              ? 'main'
              : args[0] === 'show'
                ? JSON.stringify({ entries: held.journal })
                : '',
          migrate: () => {
            expect(migrationWindow(db())?.migration).toBe(held.pending.tag)
            expect(migrationDrain(db())).toBeNull()
            throw new Error('injected migration failure')
          },
        },
      ),
    ).rejects.toThrow('injected migration failure')
    expect(migrationWindow(db())).toBeNull()
    expect(migrationDrain(db())).toBeNull()
  } finally {
    held.restore()
  }
})

test('a throwing window clear does not replace the migrate failure', async () => {
  const held = incomingAdditiveMigration()
  const hiddenDatabase = `${DB_PATH}.window-clear-failure-test`
  let databaseHidden = false
  try {
    await expect(
      machineUpdateCommand(
        { log: () => {} },
        {
          cwd: dir,
          authorityRefusal: () => null,
          project: () => ({
            name: 'migration-update-fixture',
            path: dir,
            settings: { trunk: 'main' },
          }),
          git: (_cwd, args) =>
            args[0] === 'branch'
              ? 'main'
              : args[0] === 'show'
                ? JSON.stringify({ entries: held.journal })
                : args[0] === 'rev-parse'
                  ? 'before-commit'
                  : '',
          migrate: () => {
            renameSync(DB_PATH, hiddenDatabase)
            databaseHidden = true
            throw new Error('original migrate failure')
          },
        },
      ),
    ).rejects.toThrow(/original migrate failure.*clearing the migration guard also failed/)
  } finally {
    if (databaseHidden) renameSync(hiddenDatabase, DB_PATH)
    held.restore()
  }
})

test('a non-additive update waits for an admitted resume, then migrates behind the fence', async () => {
  const database = db()
  fixtureProjectRecordId(database)
  const held = holdBackLastNonAdditiveMigration(database)
  const pending = held.pending
  const events: string[] = []
  const lines: string[] = []
  const runId = randomUUID()
  const resumeId = randomUUID()
  database
    .query(
      `INSERT INTO run
       (record_id,number,started_at,agent,job,prompt_sha,prompt_bytes,prompt_head,status,project_record_id)
       VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM run),datetime('now'),'codex','migration-fixture','sha',0,'','ok',
               (SELECT record_id FROM project ORDER BY name LIMIT 1))`,
    )
    .run(runId)
  const lease = acquireRunLease(runId)
  let released = false
  let sleeps = 0
  try {
    await machineUpdateCommand(
      { log: (line) => lines.push(line) },
      {
        cwd: dir,
        authorityRefusal: () => null,
        project: () => ({
          name: 'migration-update-fixture',
          path: dir,
          settings: { trunk: 'main' },
        }),
        git: (_cwd, args) => {
          if (args[0] === 'branch') return 'main'
          if (args[0] === 'show') return JSON.stringify({ entries: migrationJournal() })
          if (args.includes('pull')) {
            expect(migrationDrain(db())?.migration).toBe(pending.tag)
            events.push('pull')
          }
          return ''
        },
        sleep: async () => {
          sleeps += 1
          if (sleeps === 1) {
            lease.release()
            released = true
          } else {
            database.query("UPDATE run SET status='ok' WHERE record_id=?").run(resumeId)
            events.push('resume-finished')
          }
        },
        afterDrainPromoted: () => {
          if (database.query('SELECT record_id FROM run WHERE record_id=?').get(resumeId)) return
          database
            .query(
              `INSERT INTO run
               (record_id,number,started_at,agent,job,prompt_sha,prompt_bytes,prompt_head,status,project_record_id)
               VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM run),datetime('now'),'codex','migration-resume','sha',0,'','running',
                       (SELECT record_id FROM project ORDER BY name LIMIT 1))`,
            )
            .run(resumeId)
          events.push('resume-admitted')
        },
        migrate: () => {
          expect(migrationDrain(db())?.phase).toBe('migrating')
          events.push('migrate')
        },
        ...NO_POST_UPDATE,
      },
    )
  } finally {
    if (!released) lease.release()
    removeFreeRunLease(runId)
    database.query('DELETE FROM run WHERE record_id=?').run(resumeId)
    held.restore()
  }
  expect(events).toEqual(['resume-admitted', 'resume-finished', 'pull', 'migrate'])
  expect(lines.some((line) => line.includes(`waiting on ${runId} (ok, holder pid unknown)`))).toBe(
    true,
  )
  expect(
    lines.some((line) => line.includes(`waiting on ${resumeId} (running, holder pid unknown)`)),
  ).toBe(true)
  expect(migrationDrain(db())).toBeNull()
})

test('machine update clears the drain marker when the bounded wait expires', async () => {
  const database = db()
  fixtureProjectRecordId(database)
  const held = holdBackLastNonAdditiveMigration(database)
  const runId = randomUUID()
  database
    .query(
      `INSERT INTO run
       (record_id,number,started_at,agent,job,prompt_sha,prompt_bytes,prompt_head,status,pid,project_record_id)
       VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM run),datetime('now'),'codex','migration-bound','sha',0,'','ok',?,
               (SELECT record_id FROM project ORDER BY name LIMIT 1))`,
    )
    .run(runId, process.pid)
  const lease = acquireRunLease(runId)
  let nowCalls = 0
  let applied = false
  try {
    await expect(
      machineUpdateCommand(
        { log: () => {} },
        {
          cwd: dir,
          authorityRefusal: () => null,
          project: () => ({
            name: 'migration-update-fixture',
            path: dir,
            settings: { trunk: 'main' },
          }),
          git: (_cwd, args) => {
            if (args[0] === 'branch') return 'main'
            if (args.includes('pull')) applied = true
            return args[0] === 'show' ? JSON.stringify({ entries: migrationJournal() }) : ''
          },
          migrate: () => {
            applied = true
          },
          now: () => (nowCalls++ === 0 ? 0 : Number.MAX_SAFE_INTEGER),
          sleep: async () => {},
        },
      ),
    ).rejects.toThrow(
      `rerun with ${PLATFORM_SLUG} --override database.runs-in-flight --reason <why the refusal does not apply> before the command`,
    )
    expect(applied).toBe(false)
    expect(migrationDrain(db())).toBeNull()
  } finally {
    lease.release()
    removeFreeRunLease(runId)
    database.query('DELETE FROM run WHERE record_id=?').run(runId)
    held.restore()
  }
})

test('machine update refuses a live drain with its holder named', async () => {
  setMigrationDrain(db(), '0155_rebuild', 'draining', {
    pid: process.pid,
    startTime: null,
  })
  try {
    await expect(
      machineUpdateCommand(
        { log: () => {} },
        {
          cwd: dir,
          authorityRefusal: () => null,
          project: () => ({
            name: 'migration-update-fixture',
            path: dir,
            settings: { trunk: 'main' },
          }),
          git: (_cwd, args) =>
            args[0] === 'branch'
              ? 'main'
              : args[0] === 'show'
                ? JSON.stringify({ entries: migrationJournal() })
                : '',
        },
      ),
    ).rejects.toThrow(`holder pid ${process.pid}`)
  } finally {
    db().query("DELETE FROM schema_meta WHERE key='migration_drain'").run()
  }
})

test('machine update requires the registered landing branch in the main checkout', async () => {
  await expect(
    machineUpdateCommand(
      { log: () => {} },
      {
        cwd: dir,
        authorityRefusal: () => null,
        project: () => ({
          name: 'migration-update-fixture',
          path: dir,
          settings: { trunk: 'main' },
        }),
        git: (_cwd, args) => (args[0] === 'branch' ? 'release' : ''),
      },
    ),
  ).rejects.toThrow(
    `registered landing branch is main, but ${dir} is on release\nrefusal: database.machine-update-main-checkout-off-trunk\ncleared by: run git -C '${dir}' switch 'main', then retry`,
  )
})

test('machine update refuses the BOTTEGA_ORCHESTRATOR_DB override', async () => {
  await expect(lockedMachineUpdateCommand({ log: () => {} })).rejects.toThrow(
    'refusing machine update through BOTTEGA_ORCHESTRATOR_DB',
  )
})

test('machine update takes the update lock', async () => {
  await withMachineUpdateLock(async () => {
    await expect(
      lockedMachineUpdateCommand(
        { log: () => {} },
        { authorityRefusal: () => null, lockWaitMs: 0, now: () => 0, sleep: async () => {} },
      ),
    ).rejects.toThrow('another update is running')
  })
})

test('machine update refuses a version argument for a checkout', async () => {
  await expect(
    machineUpdateCommand({ log: () => {} }, { authorityRefusal: () => null }, 'v1.2.3'),
  ).rejects.toThrow(
    `a checkout updates to its registered landing branch; run ${PLATFORM_SLUG} machine update`,
  )
})

test('machine update refuses an installation that is not a registered main checkout', async () => {
  await expect(
    machineUpdateCommand(
      { log: () => {} },
      {
        cwd: dir,
        authorityRefusal: () => null,
        project: () => null,
      },
    ),
  ).rejects.toThrow(
    `refusing machine update: this installation's root ${dir} is not a registered main checkout; run the registered main checkout's bin/${PLATFORM_SLUG} machine update, or unset ${INSTALL_HOME_ENV} if it points elsewhere`,
  )
})

test('machine update chooses the running checkout when install home names a distribution', async () => {
  const designated = mkdtempSync(join(tmpdir(), 'machine-update-designated-release.'))
  const previous = process.env[INSTALL_HOME_ENV]
  writeFileSync(
    join(designated, DIST_MANIFEST),
    JSON.stringify({
      name: PLATFORM_NAME,
      version: '1.2.3',
      built: '2026-11-05T12:00:00.000Z',
      commit: 'abc1234',
    }),
  )
  process.env[INSTALL_HOME_ENV] = designated
  try {
    await expect(
      machineUpdateCommand(
        { log: () => {} },
        { authorityRefusal: () => null, project: () => null },
      ),
    ).rejects.toThrow(
      `refusing machine update: this installation's root ${designated} is not a registered main checkout`,
    )
  } finally {
    if (previous === undefined) delete process.env[INSTALL_HOME_ENV]
    else process.env[INSTALL_HOME_ENV] = previous
    rmSync(designated, { recursive: true, force: true })
  }
})

test(`machine update targets the ${PLATFORM_NAME} checkout when the caller is another project`, async () => {
  const target = dir
  const caller = resolve(dir, 'other-project')
  const projectPaths: string[] = []
  const gitCwds: string[] = []
  const lines: string[] = []
  await machineUpdateCommand(
    { log: (line) => lines.push(line) },
    {
      cwd: target,
      callerCwd: caller,
      authorityRefusal: () => null,
      project: (cwd) => {
        projectPaths.push(cwd)
        return { name: PLATFORM_SLUG, path: target, settings: { trunk: 'main' } }
      },
      git: (cwd, args) => {
        gitCwds.push(cwd)
        if (args[0] === 'branch') return 'main'
        return args[0] === 'show' ? JSON.stringify({ entries: migrationJournal() }) : ''
      },
      migrate: () => {},
      ...NO_POST_UPDATE,
    },
  )
  expect(lines[0]).toBe(`updating the ${PLATFORM_NAME} checkout at ${target}`)
  expect(lines).toHaveLength(1)
  expect(projectPaths).toEqual([target])
  expect(gitCwds).toEqual(Array(6).fill(target))
})

test('machine update defaults the target to the installation root', async () => {
  const target = installRoot()
  const projectPaths: string[] = []
  const gitCwds: string[] = []
  let journalRef = ''
  await machineUpdateCommand(
    { log: () => {} },
    {
      callerCwd: resolve(dir, 'other-project'),
      authorityRefusal: () => null,
      project: (cwd) => {
        projectPaths.push(cwd)
        return { name: PLATFORM_SLUG, path: target, settings: { trunk: 'main' } }
      },
      git: (cwd, args) => {
        gitCwds.push(cwd)
        if (args[0] === 'branch') return 'main'
        if (args[0] === 'show') {
          journalRef = args[1] ?? ''
          return JSON.stringify({ entries: migrationJournal() })
        }
        return ''
      },
      migrate: () => {},
      ...NO_POST_UPDATE,
    },
  )
  expect(projectPaths).toEqual([target])
  expect(gitCwds).toEqual(Array(6).fill(target))
  expect(journalRef).toBe(`origin/main:${ORCHESTRATOR_MIGRATION_JOURNAL_SOURCE.path}`)
})

test('checkout update hands post-update work to the pulled checkout once', async () => {
  const target = mkdtempSync(join(tmpdir(), 'machine-update-checkout.'))
  const handoffs: PostUpdateHandoffInput[] = []
  writeFileSync(join(target, 'package.json'), JSON.stringify({ name: PLATFORM_SLUG }))
  try {
    await machineUpdateCommand(
      { log: () => {} },
      {
        cwd: target,
        identity: {
          kind: 'checkout',
          root: join(target, 'running-checkout'),
          version: 'development',
        },
        authorityRefusal: () => null,
        project: () => ({
          name: 'migration-update-fixture',
          path: target,
          settings: { trunk: 'main' },
        }),
        git: (_cwd, args) =>
          args[0] === 'branch'
            ? 'main'
            : args[0] === 'show'
              ? JSON.stringify({ entries: migrationJournal() })
              : '',
        migrate: () => {},
        handoffPostUpdate: (input) => handoffs.push(input),
      },
    )
    expect(handoffs).toEqual([
      {
        binary: resolve(target, 'bin', PLATFORM_SLUG),
        path: { path: 'checkout', checkout: target, branch: 'main', beforePull: '' },
        presentation: expect.any(Object),
      },
    ])
  } finally {
    rmSync(target, { recursive: true, force: true })
  }
})

test('distribution update hands post-update work to the installed target once', async () => {
  const target = realpathSync(process.execPath)
  const handoffs: PostUpdateHandoffInput[] = []
  let updated = false
  await machineUpdateCommand(
    { log: () => {} },
    {
      authorityRefusal: () => null,
      identity: {
        kind: 'distribution',
        root: resolve(target, '..'),
        manifest: {
          name: PLATFORM_NAME,
          version: '1.2.3',
          built: '2026-11-06T12:00:00.000Z',
          commit: 'abc1234',
        },
      },
      updateDistribution: async () => {
        updated = true
      },
      handoffPostUpdate: (input) => handoffs.push(input),
    },
  )
  expect(updated).toBeTrue()
  expect(handoffs).toEqual([
    {
      binary: target,
      path: { path: 'distribution' },
      presentation: expect.any(Object),
    },
  ])
})

test('machine update refuses a declared live drop before the checkout or store moves', async () => {
  const database = db()
  database.exec(
    'CREATE TABLE update_drop_fixture(id INTEGER); INSERT INTO update_drop_fixture VALUES (1)',
  )
  const snapshot = () => ({
    schema: database.query('SELECT * FROM sqlite_master ORDER BY name').all(),
    rows: database.query('SELECT * FROM update_drop_fixture').all(),
    version: database.query('PRAGMA user_version').get(),
    journal: database.query('SELECT * FROM orch_migrations ORDER BY id').all(),
  })
  const before = snapshot()
  let head = 'before'
  const incoming = incomingAdditiveMigration()
  Object.assign(incoming.pending, {
    compatibility: 'fenced',
    drops: [
      {
        target: 'update_drop_fixture',
        live: 'SELECT count(*) FROM update_drop_fixture',
        clearedBy: { kind: 'edit', text: 'Drain fixture' },
      },
    ],
  })
  const deps = successfulMachineUpdateDeps()
  try {
    await expect(
      machineUpdateCommand(
        { log: () => {} },
        {
          ...deps,
          git: (cwd, args) => {
            if (args[0] === 'show') return JSON.stringify({ entries: incoming.journal })
            if (args.includes('pull')) head = 'after'
            return deps.git(cwd, args)
          },
        },
      ),
    ).rejects.toThrow(/update_drop_fixture: 1 live rows[\s\S]*migration\.live-rows/)
    expect(head).toBe('before')
    expect(snapshot()).toEqual(before)
  } finally {
    database.exec('DROP TABLE update_drop_fixture')
  }
})
