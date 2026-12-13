import { expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record-id.ts'
import { applyMigrations } from './migrations.ts'
import { migrationBoundaryTestDatabase } from './test-database.fixture.ts'

test('board relay attempt migration records only the six delivery statuses', () => {
  const database = migrationBoundaryTestDatabase('0251_board_relay_attempt')
  try {
    expect(applyMigrations(database)).toContain('0251_board_relay_attempt')
    const insert = database.query(
      `INSERT INTO board_relay_attempt
       (record_id,emission_id,reader_session,message_source,message_record_id,status,recorded_at)
       VALUES (?,?,?,?,?,?,?)`,
    )
    for (const status of [
      'delivered',
      'held',
      'denied',
      'expired',
      'no-status',
      'socket-error',
    ])
      expect(() =>
        insert.run(
          newRecordId(),
          newRecordId(),
          'reader',
          'hosted',
          newRecordId(),
          status,
          '2026-12-13T18:00:00.000Z',
        ),
      ).not.toThrow()
    expect(() =>
      insert.run(
        newRecordId(),
        newRecordId(),
        'reader',
        'hosted',
        newRecordId(),
        'unknown',
        '2026-12-13T18:00:00.000Z',
      ),
    ).toThrow()
  } finally {
    database.close()
  }
})
