#!/usr/bin/env bun
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startBoundedSync } from '../shared/bounded-process.ts'
import { analyzeForcedRlsDml, type ForcedRlsDmlFinding } from './postgres-migration-rls.ts'

const root = fileURLToPath(new URL('..', import.meta.url))
const drizzleKit = join(root, 'node_modules', '.bin', 'drizzle-kit')
const migrationsFolder = join(root, 'shared', 'record', 'migrations')
const repairedMigration = '20260924201224_dev_917_doc_latest_revision_repair'
const executeKeyword = 'EXECUTE'

type MigrationException = ForcedRlsDmlFinding & { migration: string; reasonText: string }

const APPLIED_MIGRATION_EXCEPTIONS: readonly MigrationException[] = [
  {
    migration: '20261231033610_dev_3127_flow_workflow_ownership',
    table: '*',
    operation: 'EXECUTE',
    reason: 'dynamic-sql-force-enabled',
    reasonText: `${executeKeyword}s a rewritten CREATE OR REPLACE FUNCTION definition: DDL, writes no rows`,
  },
  {
    migration: '20261228173915_dev_3034_task_document_revision_force',
    table: '*',
    operation: 'EXECUTE',
    reason: 'dynamic-sql-force-enabled',
    reasonText: `${executeKeyword}s a rewritten CREATE OR REPLACE FUNCTION definition: DDL, writes no rows`,
  },
  {
    migration: '20261228011023_dev_3053_ssh_host',
    table: '*',
    operation: 'EXECUTE',
    reason: 'dynamic-sql-force-enabled',
    reasonText: `${executeKeyword}s a rewritten CREATE OR REPLACE FUNCTION definition: DDL, writes no rows`,
  },
  {
    migration: '20261215224557_dev_2906_lifecycle_project_move',
    table: '*',
    operation: 'EXECUTE',
    reason: 'dynamic-sql-force-enabled',
    reasonText: `${executeKeyword}s a rewritten CREATE OR REPLACE FUNCTION definition: DDL, writes no rows`,
  },
  {
    migration: '20261210161203_dev_2802_refusal_override_force',
    table: '*',
    operation: 'EXECUTE',
    reason: 'dynamic-sql-force-enabled',
    reasonText: `${executeKeyword}s a rewritten CREATE OR REPLACE FUNCTION definition: DDL, writes no rows`,
  },
  {
    migration: '20261209150336_dev_2761_config_value_project_move',
    table: '*',
    operation: 'EXECUTE',
    reason: 'dynamic-sql-force-enabled',
    reasonText: `${executeKeyword}s a rewritten CREATE OR REPLACE FUNCTION definition: DDL, writes no rows`,
  },
  {
    migration: '20261123070218_dev_2487_space_agent_force',
    table: '*',
    operation: 'EXECUTE',
    reason: 'dynamic-sql-force-enabled',
    reasonText: `${executeKeyword}s a rewritten CREATE OR REPLACE FUNCTION definition: DDL, writes no rows`,
  },
  {
    migration: '20261120033811_dev_2479_hub_applied_change_prune',
    table: '*',
    operation: 'EXECUTE',
    reason: 'dynamic-sql-force-enabled',
    reasonText: `${executeKeyword}s a rewritten CREATE OR REPLACE FUNCTION definition: DDL, writes no rows`,
  },
  {
    migration: '20261116134103_dev_2354_context_review_force',
    table: '*',
    operation: 'EXECUTE',
    reason: 'dynamic-sql-force-enabled',
    reasonText: `${executeKeyword}s a rewritten CREATE OR REPLACE FUNCTION definition: DDL, writes no rows`,
  },
  {
    migration: '20261115234913_dev_2343_hook_emission_force',
    table: '*',
    operation: 'EXECUTE',
    reason: 'dynamic-sql-force-enabled',
    reasonText: `${executeKeyword}s a rewritten CREATE OR REPLACE FUNCTION definition: DDL, writes no rows`,
  },
  {
    migration: '20261115203645_dev_2331_question_routes',
    table: '*',
    operation: 'EXECUTE',
    reason: 'dynamic-sql-force-enabled',
    reasonText: `${executeKeyword}s a rewritten CREATE OR REPLACE FUNCTION definition: DDL, writes no rows`,
  },
  {
    migration: '20261113203534_dev_2299_review_funnel_json_checks',
    table: '*',
    operation: 'EXECUTE',
    reason: 'dynamic-sql-force-enabled',
    reasonText: `${executeKeyword}s a rewritten CREATE OR REPLACE FUNCTION definition: DDL, writes no rows`,
  },
  {
    migration: '20261113172257_dev_2293_context_item_backfill',
    table: '*',
    operation: 'EXECUTE',
    reason: 'dynamic-sql-force-enabled',
    reasonText: `${executeKeyword}s a rewritten CREATE OR REPLACE FUNCTION definition: DDL, writes no rows`,
  },
  {
    migration: '20261113154708_dev_2293_brief_injection_force',
    table: '*',
    operation: 'EXECUTE',
    reason: 'dynamic-sql-force-enabled',
    reasonText: `${executeKeyword}s a rewritten CREATE OR REPLACE FUNCTION definition: DDL, writes no rows`,
  },
  {
    migration: '20261113124122_dev_2249_machine_join_functions',
    table: '*',
    operation: 'EXECUTE',
    reason: 'dynamic-sql-force-enabled',
    reasonText: `${executeKeyword}s a rewritten CREATE OR REPLACE FUNCTION definition: DDL, writes no rows`,
  },
  {
    migration: '20261113103058_dev_2249_machine_trust_log_teardown',
    table: '*',
    operation: 'EXECUTE',
    reason: 'dynamic-sql-force-enabled',
    reasonText: `${executeKeyword}s a rewritten CREATE OR REPLACE FUNCTION definition: DDL, writes no rows`,
  },
  {
    migration: '20261111140000_dev_2257_no_destination_write_coverage_start',
    table: '*',
    operation: 'EXECUTE',
    reason: 'dynamic-sql-force-enabled',
    reasonText: `${executeKeyword}s a CREATE FUNCTION statement with a fixed timestamp literal: DDL, writes no rows`,
  },
  {
    migration: '20261111133157_dev_2257_no_destination_write_prune',
    table: '*',
    operation: 'EXECUTE',
    reason: 'dynamic-sql-force-enabled',
    reasonText: `${executeKeyword}s a rewritten CREATE OR REPLACE FUNCTION definition: DDL, writes no rows`,
  },
  {
    migration: '20261110142438_dev_2234_task_flow_invariants',
    table: '*',
    operation: 'EXECUTE',
    reason: 'dynamic-sql-force-enabled',
    reasonText: `${executeKeyword}s a rewritten CREATE OR REPLACE FUNCTION definition: DDL, writes no rows`,
  },
  {
    migration: '20260915235059_run_record_force_and_operator',
    table: 'membership',
    operation: 'INSERT',
    reason: 'force-enabled',
    reasonText: 'already applied; app.space_id is bound to the inserted platform membership space',
  },
  {
    migration: '20260916153346_auth_model_force_and_grants',
    table: 'space',
    operation: 'UPDATE',
    reason: 'force-enabled',
    reasonText:
      'already applied; the following slug NOT NULL constraint guarantees the update succeeded',
  },
  {
    migration: '20260918161600_dev_803_send_recipient_append_only',
    table: '*',
    operation: 'EXECUTE',
    reason: 'dynamic-sql-force-enabled',
    reasonText: `${executeKeyword}s a rewritten CREATE OR REPLACE FUNCTION definition: DDL, writes no rows`,
  },
  {
    migration: '20261103185538_dev_2093_config_access_project_move',
    table: '*',
    operation: 'EXECUTE',
    reason: 'dynamic-sql-force-enabled',
    reasonText: `${executeKeyword}s a rewritten CREATE OR REPLACE FUNCTION definition: DDL, writes no rows`,
  },
  {
    migration: '20261106001303_dev_2121_retire_change_writers',
    table: '*',
    operation: 'EXECUTE',
    reason: 'dynamic-sql-force-enabled',
    reasonText: `${executeKeyword}s a rewritten CREATE OR REPLACE FUNCTION definition: DDL, writes no rows`,
  },
  {
    migration: '20261108021243_dev_2154_board_successor_functions',
    table: '*',
    operation: 'EXECUTE',
    reason: 'dynamic-sql-force-enabled',
    reasonText: `${executeKeyword}s a rewritten CREATE OR REPLACE FUNCTION definition: DDL, writes no rows`,
  },
  {
    migration: '20261108202901_dev_2203_credential_project_move',
    table: '*',
    operation: 'EXECUTE',
    reason: 'dynamic-sql-force-enabled',
    reasonText: `${executeKeyword}s a rewritten CREATE OR REPLACE FUNCTION definition: DDL, writes no rows`,
  },
  {
    migration: '20261104032550_dev_2087_outside_board_definer',
    table: '*',
    operation: 'EXECUTE',
    reason: 'dynamic-sql-force-enabled',
    reasonText: `${executeKeyword}s a rewritten CREATE OR REPLACE FUNCTION definition: DDL, writes no rows`,
  },
  {
    migration: '20260924234500_dev_921_report_project_move',
    table: '*',
    operation: 'EXECUTE',
    reason: 'dynamic-sql-force-enabled',
    reasonText: `${executeKeyword}s a rewritten CREATE OR REPLACE FUNCTION definition: DDL, writes no rows`,
  },
  {
    migration: '20261015180417_dev_1214_move_force_without_rls',
    table: '*',
    operation: 'EXECUTE',
    reason: 'dynamic-sql-force-enabled',
    reasonText: `${executeKeyword}s a rewritten CREATE OR REPLACE FUNCTION definition: DDL, writes no rows`,
  },
  {
    migration: '20261101151500_dev_1994_stranded_runs',
    table: '*',
    operation: 'EXECUTE',
    reason: 'dynamic-sql-force-enabled',
    reasonText: `${executeKeyword}s read-only count queries over catalog-discovered run foreign keys and the NO FORCE/FORCE DDL needed for those counts to see rows; writes no rows`,
  },
  {
    migration: '20260924180716_dev_906_doc_latest_revision',
    table: 'doc',
    operation: 'UPDATE',
    reason: 'force-enabled',
    reasonText: `already applied; repaired by ${repairedMigration}`,
  },
]

function run(args: string[]): string {
  const result = startBoundedSync([drizzleKit, ...args], { budget: 'process-table', cwd: root })
  const stdout = result.stdout.toString().trim()
  const stderr = result.stderr.toString().trim()
  if (stdout) console.log(stdout)
  if (stderr) console.error(stderr)
  if (result.exitCode !== 0) process.exit(1)
  return stdout
}

function isException(migration: string, finding: ForcedRlsDmlFinding): boolean {
  return APPLIED_MIGRATION_EXCEPTIONS.some(
    (exception) =>
      exception.migration === migration &&
      exception.table === finding.table &&
      exception.operation === finding.operation &&
      exception.reason === finding.reason,
  )
}

function checkForcedRlsDml(): void {
  let forcedTables = new Set<string>()
  const failures: string[] = []
  for (const migration of readdirSync(migrationsFolder).sort()) {
    const path = join(migrationsFolder, migration, 'migration.sql')
    const analysis = analyzeForcedRlsDml(readFileSync(path, 'utf8'), forcedTables)
    for (const finding of analysis.findings) {
      if (!isException(migration, finding)) {
        failures.push(`${migration}: ${finding.operation} on ${finding.table} (${finding.reason})`)
      }
    }
    forcedTables = analysis.forcedTables
  }
  if (failures.length > 0) {
    console.error(
      `Postgres migrations perform DML without bracketing FORCE ROW LEVEL SECURITY:\n${failures.join('\n')}`,
    )
    process.exit(1)
  }
}

run(['check', '--config', 'shared/record/drizzle.config.ts', '--output', 'json'])
const explained = run([
  'generate',
  '--config',
  'shared/record/drizzle.config.ts',
  '--explain',
  '--output',
  'json',
])

let envelope: unknown
try {
  envelope = JSON.parse(explained)
} catch {
  console.error('drizzle-kit generate --explain did not return a JSON envelope')
  process.exit(1)
}
if (
  envelope === null ||
  typeof envelope !== 'object' ||
  !('status' in envelope) ||
  envelope.status !== 'no_changes'
) {
  console.error('Postgres schema has an ungenerated migration')
  process.exit(1)
}

checkForcedRlsDml()
