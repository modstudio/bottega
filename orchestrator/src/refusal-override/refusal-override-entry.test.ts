import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DB_PATH, db } from '../database/db.ts'
import { behindStoreReader } from './refusal-override-entry.ts'

test('an override can be proven on a store with pending migrations, without writing to it', () => {
  const folder = mkdtempSync(join(tmpdir(), 'override-behind-'))
  const path = join(folder, 'orchestrator.db')
  try {
    using behind = new Database(path)
    behind.exec('CREATE TABLE question (record_id TEXT)')
    const reader = behindStoreReader(path)
    expect(reader?.query('SELECT count(*) AS n FROM question').get()).toEqual({ n: 0 })
    expect(() => reader?.exec("INSERT INTO question VALUES ('x')")).toThrow('readonly')
    reader?.close()
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})

test('a current or missing store leaves the ordinary handle in charge', () => {
  db()
  expect(behindStoreReader(DB_PATH)).toBeNull()
  expect(behindStoreReader(join(tmpdir(), 'no-such-override-store.db'))).toBeNull()
})
