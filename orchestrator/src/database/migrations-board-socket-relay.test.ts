import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { applyMigrations } from './migrations.ts'
import { migrationBoundaryTestDatabase } from './test-database.fixture.ts'

test('socket relay delivery migration preserves populated reach rows', () => {
  const database = migrationBoundaryTestDatabase('0250_board_socket_relay_delivery')
  try {
    const rows = [
      ['session-start', 'first'],
      ['heartbeat-monitor', 'second'],
    ] as const
    const insert = database.query(
      `INSERT INTO board_reach_delivery
       (record_id,message_source,message_record_id,reader_session,reader_project,delivery_point,
        blocked_stop,audience,acknowledgement_required,posted_at,expires_at,session_started_at,
        posting_timing,concern,recorded_at,emission_id,purpose)
       VALUES (?,'hosted',?,'reader',?,?,0,?,1,
               '2026-12-13T00:00:00.000Z',NULL,'2026-12-12T00:00:00.000Z','after-session',
               'concerned','2026-12-13T00:00:01.000Z',?,'request')`,
    )
    for (const [point, suffix] of rows)
      insert.run(
        newRecordId(),
        newRecordId(),
        PLATFORM_SLUG,
        point,
        `project:${PLATFORM_SLUG}`,
        `emission-${suffix}`,
      )

    expect(applyMigrations(database)).toContain('0250_board_socket_relay_delivery')
    expect(
      database
        .query(
          'SELECT delivery_point AS point,emission_id AS emission FROM board_reach_delivery ORDER BY emission_id',
        )
        .all(),
    ).toEqual([
      { point: 'session-start', emission: 'emission-first' },
      { point: 'heartbeat-monitor', emission: 'emission-second' },
    ])
    expect(() =>
      insert.run(
        newRecordId(),
        newRecordId(),
        PLATFORM_SLUG,
        'socket-relay',
        `project:${PLATFORM_SLUG}`,
        'emission-relay',
      ),
    ).not.toThrow()
  } finally {
    database.close()
  }
})
