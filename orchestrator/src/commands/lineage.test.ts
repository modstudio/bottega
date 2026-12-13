import { expect, test } from 'bun:test'
import { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { migratedTestDatabase } from '../database/test-database.fixture.ts'
import { recordLineageDecision } from '../lineage/lineage-history.ts'
import { checkLineage } from '../lineage/lineage-service.ts'
import { appendMonitorInvocation } from '../monitor/monitor-condition-append.ts'
import { register } from './lineage.ts'

test('lineage command reports a real check and persists its monitor condition', async () => {
  const priorExitCode = process.exitCode
  const database = migratedTestDatabase()
  const program = new Command()
  register(program, {
    lineage: (input) =>
      checkLineage(
        {
          ...input,
          git: () => ({ exitCode: 1, output: '' }),
          now: (() => {
            let clock = 0
            return () => clock++
          })(),
        },
        {
          record: (decision) =>
            recordLineageDecision(decision, {
              append: (invocation) =>
                appendMonitorInvocation(invocation, {
                  database: () => database,
                  now: () => '2026-12-13T00:00:00.000Z',
                }),
              warn: () => {},
            }),
        },
      ),
  })

  try {
    await program.parseAsync([
      'node',
      PLATFORM_SLUG,
      'lineage',
      'check',
      '--evidence',
      'evidence',
      '--target',
      'target',
      '--kind',
      'release',
    ])
    expect(
      database
        .query(
          `SELECT kind,subject,detail FROM monitor_condition
           WHERE kind='lineage-not-covered' ORDER BY number DESC LIMIT 1`,
        )
        .get(),
    ).toEqual({
      kind: 'lineage-not-covered',
      subject: 'release:evidence->target',
      detail: 'diverged: the live evidence does not cover the target',
    })
  } finally {
    process.exitCode = priorExitCode ?? 0
    database.close()
  }
})
