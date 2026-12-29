import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_NAME } from '../../../shared/brand.ts'
import { registerEmbeddedAssets } from '../../../shared/embedded-assets.ts'
import {
  checkpointAndCloseDatabase,
  closeDatabaseForFixture,
  DB_PATH,
  db,
  enableSchemaReload,
  openProcessStoreHandle,
  type ProcessHandleFacts,
  registerOpenHooks,
  storeInFlightMigrationCompatibility,
  withReadOnlyDatabaseAccess,
  writableDb,
  writeOnOneShotConnection,
  writeTransaction,
} from './db.ts'
import { migrationJournal } from './migrations.ts'
import { keepJournalSidecars } from './wal-persistence.ts'
import { afterWriteCommit } from './write-commit-effects.ts'

/** A worker caller on a store the facts declare outside OS temporary state: restricted read-only. */
const restrictedHandleFacts: ProcessHandleFacts = {
  linkedWorktreeBinary: false,
  namedStoreOverride: false,
  namedStoreIsMainStore: true,
  operatorWriteInsistence: false,
  workerCaller: true,
  brokerChannel: false,
  storePathUnderTemporaryRoot: false,
}

test('write transactions run queued effects once after the outer commit', () => {
  const database = new Database(':memory:')
  database.exec('CREATE TABLE item (value INTEGER)')
  const observations: number[] = []

  writeTransaction(() => {
    database.exec('INSERT INTO item VALUES (1)')
    afterWriteCommit(database, () => {
      observations.push(
        database.query<{ count: number }, []>('SELECT count(*) AS count FROM item').get()!.count,
      )
    })
    afterWriteCommit(database, () => {
      throw new Error('best-effort effect failed')
    })
    writeTransaction(() => {
      afterWriteCommit(database, () => observations.push(2))
    }, database)
    expect(observations).toEqual([])
  }, database)

  expect(observations).toEqual([1, 2])
  database.close()
})

test('a rolled-back write transaction discards queued effects', () => {
  const database = new Database(':memory:')
  const observations: string[] = []

  expect(() =>
    writeTransaction(() => {
      afterWriteCommit(database, () => observations.push('ran'))
      throw new Error('rollback')
    }, database),
  ).toThrow('rollback')

  expect(observations).toEqual([])
  database.close()
})

test('a caught nested write transaction failure rolls back only its own writes', () => {
  const database = new Database(':memory:')
  database.exec('CREATE TABLE item (value INTEGER)')

  writeTransaction(() => {
    database.exec('INSERT INTO item VALUES (1)')
    expect(() =>
      writeTransaction(() => {
        database.exec('INSERT INTO item VALUES (2)')
        throw new Error('inner')
      }, database),
    ).toThrow('inner')
  }, database)

  expect(database.query('SELECT value FROM item').all()).toEqual([{ value: 1 }])
  database.close()
})

function hideJournalAfter(version: number): void {
  const entries = migrationJournal().slice(0, version)
  registerEmbeddedAssets({
    assets: {
      'orchestrator/migrations/meta/_journal.json': JSON.stringify({
        version: '7',
        dialect: 'sqlite',
        entries,
      }),
    },
    files: {},
    manifest: {
      name: PLATFORM_NAME,
      version: '1.2.3',
      built: '2026-11-05T12:00:00.000Z',
      commit: 'abcdef1234567890',
    },
  })
}

function prepareStaleSchemaReload(
  compatibility: string | null,
  onRefusal?: (reason: string) => void,
): {
  prior: number
  next: number
} {
  const entry = migrationJournal().find(
    (candidate) => candidate.tag === '0145_agent_trains_on_inputs',
  )!
  const prior = entry.idx
  const next = entry.idx + 1
  closeDatabaseForFixture()
  const other = new Database(DB_PATH, { readwrite: true, create: false })
  other.exec(`PRAGMA user_version = ${prior}`)
  db()
  enableSchemaReload(() => {}, onRefusal)
  other
    .query('UPDATE orch_migrations SET compatibility=? WHERE created_at=?')
    .run(compatibility, entry.when)
  other.exec(`PRAGMA user_version = ${next}`)
  other.close()
  hideJournalAfter(prior)
  return { prior, next }
}

test('schema reload uses additive store rows absent from the process journal', () => {
  try {
    prepareStaleSchemaReload('additive')
    expect(() => db()).not.toThrow()
  } finally {
    registerEmbeddedAssets(null)
    closeDatabaseForFixture()
  }
})

test('workflow evidence reads additive compatibility from store rows absent from the process journal', () => {
  try {
    prepareStaleSchemaReload('additive')
    expect(storeInFlightMigrationCompatibility()).toBe('additive')
  } finally {
    registerEmbeddedAssets(null)
    closeDatabaseForFixture()
  }
})

test.each(['fenced', null] as const)(
  'schema reload refuses a %s store row absent from the process journal',
  (compatibility) => {
    try {
      let refusal: string | undefined
      const { prior, next } = prepareStaleSchemaReload(compatibility, (reason) => {
        refusal = reason
      })
      const expected = `store migrated from version ${prior} to ${next} past this process's version; restart this process, and re-dispatch any run it was coordinating`
      expect(() => db()).toThrow(expected)
      expect(refusal).toBe(expected)
    } finally {
      registerEmbeddedAssets(null)
      closeDatabaseForFixture()
    }
  },
)

test('a writable open refuses when no hooks are registered', () => {
  closeDatabaseForFixture()
  const restore = registerOpenHooks({})
  try {
    expect(() => db()).toThrow(/registerStandardHooks\(\)/)
  } finally {
    restore()
  }
})

test('the access hook is applied once when the process handle opens', () => {
  closeDatabaseForFixture()
  let entered = 0
  const restore = registerOpenHooks({
    access: (database) => {
      entered += 1
      return database
    },
  })
  try {
    expect(db()).toBe(db())
    expect(entered).toBe(1)
  } finally {
    restore()
    closeDatabaseForFixture()
  }
})

test('a read-only command neither enters writable-open hooks nor permits a write', () => {
  closeDatabaseForFixture()
  let entered = 0
  const restore = registerOpenHooks({
    afterWritableOpen: [() => entered++],
  })
  try {
    withReadOnlyDatabaseAccess(() => {
      expect(db().query('SELECT COUNT(*) AS count FROM run').get()).toBeTruthy()
      expect(() => db().query('UPDATE run SET status=status').run()).toThrow(
        'attempt to write a readonly database',
      )
    })
    expect(entered).toBe(0)
  } finally {
    restore()
    closeDatabaseForFixture()
  }
})

test('a writable open sweeps only dead write probes and leaves none for itself', () => {
  closeDatabaseForFixture()
  const liveProbe = `__orch_write_probe_${process.ppid}`
  const reusedPidProbe = `__orch_write_probe_${process.pid}`
  const seed = new Database(DB_PATH, { readwrite: true, create: false })
  try {
    seed.exec(`
      CREATE TABLE __orch_write_probe_999999 (value INTEGER);
      CREATE TABLE "${liveProbe}" (value INTEGER);
      CREATE TABLE "${reusedPidProbe}" (value INTEGER);
      CREATE TABLE __orch_write_probe_not_a_pid (value INTEGER);
      CREATE TABLE unrelated_table (value INTEGER);
    `)
  } finally {
    seed.close()
  }

  try {
    const tables = db()
      .query(
        `SELECT name FROM sqlite_master
         WHERE type = 'table' AND (name LIKE '__orch_write_probe_%' OR name = 'unrelated_table')
         ORDER BY name`,
      )
      .all()
    expect(tables).toEqual(
      [
        { name: liveProbe },
        { name: '__orch_write_probe_not_a_pid' },
        { name: 'unrelated_table' },
      ].sort((left, right) => left.name.localeCompare(right.name)),
    )
  } finally {
    closeDatabaseForFixture()
  }
})

test('a failed stale-probe sweep does not make the connection read-only', () => {
  closeDatabaseForFixture()
  const seed = new Database(DB_PATH, { readwrite: true, create: false })
  try {
    seed.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE __orch_write_probe_999999 (id INTEGER PRIMARY KEY);
      CREATE TABLE probe_sweep_blocker (
        probe_id INTEGER NOT NULL REFERENCES __orch_write_probe_999999(id)
      );
      INSERT INTO __orch_write_probe_999999 (id) VALUES (1);
      INSERT INTO probe_sweep_blocker (probe_id) VALUES (1);
    `)
  } finally {
    seed.close()
  }

  let entered = 0
  const restore = registerOpenHooks({ afterWritableOpen: [() => entered++] })
  try {
    const database = db()
    expect(entered).toBe(1)
    expect(() => database.exec('UPDATE project SET name = name')).not.toThrow()
    expect(
      database
        .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get('__orch_write_probe_999999'),
    ).toBeTruthy()
  } finally {
    restore()
    closeDatabaseForFixture()
  }
})

test('a writable open leaves the WAL sidecars behind so a plain read-only open succeeds', () => {
  writableDb()
  checkpointAndCloseDatabase()
  // SQLite deletes these when the last connection closes unless that connection asked for a
  // persistent WAL, and a sidecar-less WAL store cannot be opened read-only at all.
  expect(existsSync(`${DB_PATH}-wal`)).toBeTrue()
  expect(existsSync(`${DB_PATH}-shm`)).toBeTrue()
  const reader = new Database(DB_PATH, { readonly: true })
  try {
    expect(reader.query('SELECT count(*) AS tables FROM sqlite_master').get()).toBeTruthy()
  } finally {
    reader.close()
  }
})

test('a restricted persistent handle sees a write made after it opened', () => {
  const root = mkdtempSync(join(tmpdir(), 'orch-persistent-reader-'))
  const path = join(root, 'orchestrator.db')
  try {
    const writable = new Database(path, { create: true })
    writable.exec(
      'PRAGMA journal_mode = WAL; CREATE TABLE t (n INTEGER); INSERT INTO t VALUES (1);',
    )
    // The last writable connection to close decides whether the sidecars survive.
    keepJournalSidecars(writable)
    writable.close()
    const handle = openProcessStoreHandle(restrictedHandleFacts, path, 'persistent')
    // The persistent handle takes plain read-only, so it sees a writer that arrives afterwards.
    expect(handle.openMode).toBe('read-only')
    try {
      const writer = new Database(path, { readwrite: true, create: false })
      keepJournalSidecars(writer)
      writer.exec('INSERT INTO t VALUES (2)')
      writer.close()
      expect(handle.database.query('SELECT count(*) AS c FROM t').get()).toEqual({ c: 2 })
    } finally {
      handle.database.close()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a store whose plain read-only open fails sends a restricted persistent handle to the named refusal', () => {
  const root = mkdtempSync(join(tmpdir(), 'orch-persistent-reader-'))
  const path = join(root, 'orchestrator.db')
  try {
    // Whether SQLite can read a sidecar-less WAL store read-only differs by platform build, so
    // the failed open is made deterministic: a file that is not a database fails on every build.
    writeFileSync(path, 'not a sqlite database'.repeat(64))
    // The immutable snapshot is never the fallback for a persistent reader, so the open is
    // refused by name.
    expect(() => openProcessStoreHandle(restrictedHandleFacts, path, 'persistent')).toThrow(
      /refusing to read the orchestrator store from a long-lived restricted process/,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a one-shot write from a read-only command commits without running any open hook', () => {
  writableDb()
  closeDatabaseForFixture()
  let entered = 0
  const restore = registerOpenHooks({ afterWritableOpen: [() => entered++] })
  try {
    let changes = 0
    withReadOnlyDatabaseAccess(() =>
      writeOnOneShotConnection((store) => {
        store.exec('CREATE TABLE one_shot_probe (n INTEGER)')
        changes = store.query('INSERT INTO one_shot_probe VALUES (1)').run().changes
      }),
    )
    expect(changes).toBe(1)
    expect(entered).toBe(0)
  } finally {
    restore()
    closeDatabaseForFixture()
  }
})
