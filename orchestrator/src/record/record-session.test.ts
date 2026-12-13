import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { RECORD_SIGN_IN_REMEDY } from '../../../shared/record-remedies.ts'
import { STATE_HOME_ENV } from '../../../shared/state-directory.ts'
import { installRecordSessionRunner } from '../../test/fixtures/record-session.ts'
import { db, openReadOnlyDatabase } from '../database/db.ts'
import { writeMigratedTestDatabase } from '../database/test-database.fixture.ts'
import { RECORD_SESSION_KEY } from './record-auth.ts'
import {
  currentRecordSession,
  parseCachedRecordUser,
  recordUserSessionFromMemberships,
  storedRecordToken,
  storedRecordTokenAsync,
} from './record-session.ts'

test('cached record users require trimmed ids and emails and normalize names', () => {
  expect(
    parseCachedRecordUser({ id: ' user-one ', email: ' one@example.test ', name: ' Ada ' }),
  ).toEqual({ id: 'user-one', email: 'one@example.test', name: 'Ada' })
  expect(parseCachedRecordUser({ id: 'user-one', email: 'one@example.test', name: ' ' })).toEqual({
    id: 'user-one',
    email: 'one@example.test',
    name: null,
  })
  expect(parseCachedRecordUser({ id: 'user-one', email: '' })).toBeNull()
  expect(parseCachedRecordUser('invalid')).toBeNull()
})

const missingKeychain = () => ({
  exitCode: 44,
  stdout: new Uint8Array(),
  stderr: new Uint8Array(),
})

test('record session refuses with the sign-in remedy when no bearer is stored', async () => {
  db().query('DELETE FROM schema_meta WHERE key=?').run(RECORD_SESSION_KEY)
  await expect(
    currentRecordSession('postgres://record.invalid/database', db(), missingKeychain),
  ).rejects.toThrow(RECORD_SIGN_IN_REMEDY)
})

test('record user session maps current memberships before exposing the active space', () => {
  const current = {
    user: { id: 'user-one' },
    session: { activeOrganizationId: 'current' },
  }
  expect(
    recordUserSessionFromMemberships('token', current, ['personal', 'current']).activeSpaceId,
  ).toBe('current')
  expect(recordUserSessionFromMemberships('token', current, ['personal']).activeSpaceId).toBeNull()
})

describe('legacy record session migration', () => {
  test('moves the legacy token to the keychain and deletes the database secret', () => {
    const token = 'legacy-fixture-token'
    db().query('INSERT INTO schema_meta (key,value) VALUES (?,?)').run(RECORD_SESSION_KEY, token)
    const writes: string[] = []
    let stored: string | null = null
    const runner = (argv: string[], stdin?: Uint8Array) => {
      if (argv[1] === 'find-generic-password') {
        return stored
          ? {
              exitCode: 0,
              stdout: new TextEncoder().encode(`${stored}\n`),
              stderr: new Uint8Array(),
            }
          : missingKeychain()
      }
      stored = token
      writes.push(new TextDecoder().decode(stdin))
      return { exitCode: 0, stdout: new Uint8Array(), stderr: new Uint8Array() }
    }
    expect(storedRecordToken(db(), runner, true)).toBe(token)
    expect(writes).toHaveLength(1)
    expect(writes[0]).toContain(token)
    expect(
      db().query('SELECT value FROM schema_meta WHERE key=?').get(RECORD_SESSION_KEY),
    ).toBeNull()
  })

  test('a linked-worktree read neither uses nor deletes the legacy database secret', () => {
    db()
      .query('INSERT INTO schema_meta (key,value) VALUES (?,?)')
      .run(RECORD_SESSION_KEY, 'legacy-fixture-token')
    expect(storedRecordToken(db(), missingKeychain, false)).toBeNull()
    expect(
      db()
        .query<{ value: string }, [string]>('SELECT value FROM schema_meta WHERE key=?')
        .get(RECORD_SESSION_KEY)?.value,
    ).toBe('legacy-fixture-token')
  })

  test('an existing keychain token wins without changing the legacy database secret', () => {
    db()
      .query('INSERT INTO schema_meta (key,value) VALUES (?,?)')
      .run(RECORD_SESSION_KEY, 'legacy-fixture-token')
    const keychain = () => ({
      exitCode: 0,
      stdout: new TextEncoder().encode('keychain-fixture-token\n'),
      stderr: new Uint8Array(),
    })
    expect(storedRecordToken(db(), keychain, true)).toBe('keychain-fixture-token')
    expect(
      db()
        .query<{ value: string }, [string]>('SELECT value FROM schema_meta WHERE key=?')
        .get(RECORD_SESSION_KEY)?.value,
    ).toBe('legacy-fixture-token')
  })

  describe('through a read-only database', () => {
    let stateHome: string
    const originalStateHome = process.env[STATE_HOME_ENV]
    const originalKeyStore = process.env.BOTTEGA_KEYSTORE

    beforeEach(() => {
      stateHome = mkdtempSync(join(tmpdir(), 'record-token-state-'))
      process.env[STATE_HOME_ENV] = stateHome
      process.env.BOTTEGA_KEYSTORE = 'file'
    })

    afterEach(() => {
      rmSync(stateHome, { recursive: true, force: true })
      if (originalStateHome === undefined) delete process.env[STATE_HOME_ENV]
      else process.env[STATE_HOME_ENV] = originalStateHome
      if (originalKeyStore === undefined) delete process.env.BOTTEGA_KEYSTORE
      else process.env.BOTTEGA_KEYSTORE = originalKeyStore
    })

    test('refuses legacy token migration and names the main-checkout remedy', () => {
      const store = join(stateHome, 'legacy-store.db')
      writeMigratedTestDatabase(store)
      const writable = new Database(store)
      writable
        .query('INSERT INTO schema_meta (key,value) VALUES (?,?)')
        .run(RECORD_SESSION_KEY, 'legacy-fixture-token')
      writable.close()

      const readonly = openReadOnlyDatabase(store)
      try {
        expect(() => storedRecordToken(readonly, undefined, true)).toThrow(
          `the record session token is still in the store's legacy row and cannot be migrated through a read-only connection\nrefusal: record.session-legacy-read-only\ncleared by: from the main checkout, run ${PLATFORM_SLUG} record whoami once, so it migrates the record session token`,
        )
      } finally {
        readonly.close()
      }
    })
  })
})

describe('cancellable record session read', () => {
  test('returns a legacy token without migrating it, leaving the keychain and row untouched', async () => {
    db()
      .query('INSERT INTO schema_meta (key,value) VALUES (?,?)')
      .run(RECORD_SESSION_KEY, 'legacy-fixture-token')
    const operations: string[] = []
    installRecordSessionRunner((argv) => {
      operations.push(argv[1]!)
      return missingKeychain()
    })
    try {
      expect(await storedRecordTokenAsync(db(), new AbortController().signal, true)).toBe(
        'legacy-fixture-token',
      )
    } finally {
      installRecordSessionRunner(null)
    }
    expect(operations).toEqual(['find-generic-password'])
    expect(
      db()
        .query<{ value: string }, [string]>('SELECT value FROM schema_meta WHERE key=?')
        .get(RECORD_SESSION_KEY)?.value,
    ).toBe('legacy-fixture-token')
  })

  test('a keychain token wins over a legacy row', async () => {
    db()
      .query('INSERT INTO schema_meta (key,value) VALUES (?,?)')
      .run(RECORD_SESSION_KEY, 'legacy-fixture-token')
    installRecordSessionRunner(() => ({
      exitCode: 0,
      stdout: new TextEncoder().encode('keychain-fixture-token\n'),
      stderr: new Uint8Array(),
    }))
    try {
      expect(await storedRecordTokenAsync(db(), undefined, true)).toBe('keychain-fixture-token')
    } finally {
      installRecordSessionRunner(null)
    }
  })
})
