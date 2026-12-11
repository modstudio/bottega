import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CONFIG_HOME_ENV, PLATFORM_ENV_FILE_ENV } from '../../../shared/config-directory.ts'
import { setMachineValue } from '../../../shared/machine-config.ts'
import { BOARD_HOSTED_ADOPTED_KEY, boardMode, boardModeForId } from './board-mode.ts'

function memoryBoard(): Database {
  const database = new Database(':memory:')
  database.run('CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  return database
}

test('an adopted board is hosted when machine config provides the endpoint', () => {
  const root = mkdtempSync(join(tmpdir(), 'board-mode-url-'))
  const database = memoryBoard()
  try {
    database
      .query('INSERT INTO schema_meta (key, value) VALUES (?, ?)')
      .run(BOARD_HOSTED_ADOPTED_KEY, '1')
    const config = join(root, 'config')
    const environment = { [CONFIG_HOME_ENV]: config }
    setMachineValue('record.api_url', 'https://record.example.test', environment)

    expect(boardMode('shared', environment, database)).toBe('hosted')
  } finally {
    database.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('a machine-local operation does not read an unavailable environment file', () => {
  const database = memoryBoard()
  try {
    expect(
      boardMode('machine-audience', { [PLATFORM_ENV_FILE_ENV]: '/dev/null/unavailable' }, database),
    ).toBe('local')
  } finally {
    database.close()
  }
})

test('an invalid id is refused without reading an unavailable environment file', () => {
  const database = memoryBoard()
  try {
    expect(() =>
      boardModeForId(
        'not-an-id',
        'message',
        { [PLATFORM_ENV_FILE_ENV]: '/dev/null/unavailable' },
        database,
      ),
    ).toThrow('message must be either a positive integer string')
  } finally {
    database.close()
  }
})

test('a hosted id on an unadopted install does not read an unavailable environment file', () => {
  const database = memoryBoard()
  try {
    expect(() =>
      boardModeForId(
        '01990000-0000-7000-8000-000000000001',
        'message',
        { [PLATFORM_ENV_FILE_ENV]: '/dev/null/unavailable' },
        database,
      ),
    ).toThrow('this install has not adopted the hosted board')
  } finally {
    database.close()
  }
})

test('a hosted id on an adopted install reports missing machine configuration', () => {
  const database = memoryBoard()
  try {
    database
      .query('INSERT INTO schema_meta (key, value) VALUES (?, ?)')
      .run(BOARD_HOSTED_ADOPTED_KEY, '1')
    expect(() =>
      boardModeForId(
        '01990000-0000-7000-8000-000000000001',
        'message',
        {
          [CONFIG_HOME_ENV]: '/tmp/dev-1144-unavailable-config',
          [PLATFORM_ENV_FILE_ENV]: '/dev/null/unavailable',
        },
        database,
      ),
    ).toThrow('BOTTEGA_RECORD_API_URL is not configured')
  } finally {
    database.close()
  }
})
