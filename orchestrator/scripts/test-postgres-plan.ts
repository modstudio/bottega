import {
  RECORD_ACTOR_ROLE,
  RECORD_AUTH_ROLE,
  RECORD_OWNER_ROLE,
} from '../../shared/record/schema.ts'

export const POSTGRES_PARTS = ['rls', 'migrations', 'record'] as const
type PostgresPart = (typeof POSTGRES_PARTS)[number]

export function postgresPart(argv: readonly string[]): PostgresPart | undefined {
  const parts = argv.filter((arg) => arg === '--part' || arg.startsWith('--part='))
  if (parts.length === 0) return undefined
  const name = parts[0]?.slice('--part='.length)
  const part = POSTGRES_PARTS.find((candidate) => candidate === name)
  if (parts.length !== 1 || !part)
    throw new Error(
      `use exactly one of: ${POSTGRES_PARTS.map((part) => `--part=${part}`).join(', ')}`,
    )
  return part
}

const LIVE_COPY_PHASE_TIMEOUT_MS = 900_000
// Migrate never calls the API; this placeholder only declares a hosted-record install.
const RECORD_API_URL = 'http://127.0.0.1:9'
type Fixture = {
  port: string
  container: string
  falsifyMode: string
  sourceOrchDb: string
  sourceHubDb: string
}
type Leg = { name: string; argv: string[]; env: Record<string, string> }

function leg(name: string, argv: string[], env: Record<string, string>): Leg {
  return { name, argv, env }
}

function migrationLegs({ port }: Fixture): Leg[] {
  const hostedProjectCleanupMigrationUrl = `postgres://${RECORD_OWNER_ROLE}:owner-password@127.0.0.1:${port}/hosted_project_cleanup_migration`
  const hostedProjectCleanupCollisionUrl = `postgres://${RECORD_OWNER_ROLE}:owner-password@127.0.0.1:${port}/hosted_project_cleanup_collision`
  const migrationNoticeUrl = `postgres://${RECORD_OWNER_ROLE}:owner-password@127.0.0.1:${port}/migration_notice`
  const migrationCompatibilityUrl = `postgres://${RECORD_OWNER_ROLE}:owner-password@127.0.0.1:${port}/migration_compatibility`
  const strandedRunsUrl = `postgres://${RECORD_OWNER_ROLE}:owner-password@127.0.0.1:${port}/stranded_runs_migration`
  const strandedRunsMismatchUrl = `postgres://${RECORD_OWNER_ROLE}:owner-password@127.0.0.1:${port}/stranded_runs_mismatch`
  const strandedRunsReferenceUrl = `postgres://${RECORD_OWNER_ROLE}:owner-password@127.0.0.1:${port}/stranded_runs_reference`
  const strandedRunsEmptyUrl = `postgres://${RECORD_OWNER_ROLE}:owner-password@127.0.0.1:${port}/stranded_runs_empty`
  const strandedRunsSelfReferenceUrl = `postgres://${RECORD_OWNER_ROLE}:owner-password@127.0.0.1:${port}/stranded_runs_self_reference`
  return [
    leg(
      'migrationClient',
      ['bun', 'test', '--timeout', '30000', 'src/postgres/postgres-migrate.test.ts'],
      {
        BOTTEGA_TEST_MIGRATION_NOTICE_URL: migrationNoticeUrl,
        BOTTEGA_TEST_MIGRATION_COMPATIBILITY_URL: migrationCompatibilityUrl,
      },
    ),
    leg(
      'strandedRunsMigration',
      ['bun', 'test', '--timeout', '30000', 'src/postgres/postgres-migrate-stranded-runs.test.ts'],
      {
        BOTTEGA_TEST_STRANDED_RUNS_URL: strandedRunsUrl,
        BOTTEGA_TEST_STRANDED_RUNS_MISMATCH_URL: strandedRunsMismatchUrl,
        BOTTEGA_TEST_STRANDED_RUNS_REFERENCE_URL: strandedRunsReferenceUrl,
        BOTTEGA_TEST_STRANDED_RUNS_EMPTY_URL: strandedRunsEmptyUrl,
        BOTTEGA_TEST_STRANDED_RUNS_SELF_REFERENCE_URL: strandedRunsSelfReferenceUrl,
      },
    ),
    leg(
      'hostedProjectCleanupMigration',
      [
        'bun',
        'test',
        '--timeout',
        '30000',
        'src/postgres/postgres-migrate-hosted-project-cleanup.test.ts',
      ],
      {
        BOTTEGA_TEST_HOSTED_PROJECT_CLEANUP_URL: hostedProjectCleanupMigrationUrl,
        BOTTEGA_TEST_HOSTED_PROJECT_CLEANUP_COLLISION_URL: hostedProjectCleanupCollisionUrl,
      },
    ),
  ]
}

function accessMigrationLegs({ port }: Fixture): Leg[] {
  const recipientMigrationUrl = `postgres://${RECORD_OWNER_ROLE}:owner-password@127.0.0.1:${port}/recipient_migration`
  const hostedTaskIdMigrationUrl = `postgres://${RECORD_OWNER_ROLE}:owner-password@127.0.0.1:${port}/hosted_task_id_migration`
  const publicRoleMigrationUrl = `postgres://${RECORD_OWNER_ROLE}:owner-password@127.0.0.1:${port}/public_role_migration`
  const publicRoleMigrationSuperuserUrl = `postgres://postgres:postgres@127.0.0.1:${port}/public_role_migration`
  const boardSharedSpaceMigrationUrl = `postgres://${RECORD_OWNER_ROLE}:owner-password@127.0.0.1:${port}/board_shared_space_migration`
  const boardSharedSpaceInvalidMigrationUrl = `postgres://${RECORD_OWNER_ROLE}:owner-password@127.0.0.1:${port}/board_shared_space_invalid_migration`
  const boardReaderRunMigrationUrl = `postgres://${RECORD_OWNER_ROLE}:owner-password@127.0.0.1:${port}/board_reader_run_migration`
  return [
    leg(
      'boardSharedSpaceMigration',
      [
        'bun',
        'test',
        '--timeout',
        '30000',
        'src/postgres/postgres-migrate-board-shared-space.test.ts',
      ],
      {
        BOTTEGA_TEST_BOARD_SHARED_SPACE_MIGRATION_URL: boardSharedSpaceMigrationUrl,
        BOTTEGA_TEST_BOARD_SHARED_SPACE_INVALID_MIGRATION_URL: boardSharedSpaceInvalidMigrationUrl,
        BOTTEGA_TEST_BOARD_READER_RUN_MIGRATION_URL: boardReaderRunMigrationUrl,
      },
    ),
    leg(
      'publicRoleMigration',
      ['bun', 'test', '--timeout', '30000', 'src/postgres/postgres-migrate-public-role.test.ts'],
      {
        BOTTEGA_TEST_PUBLIC_ROLE_MIGRATION_URL: publicRoleMigrationUrl,
        BOTTEGA_TEST_PUBLIC_ROLE_MIGRATION_SUPERUSER_URL: publicRoleMigrationSuperuserUrl,
      },
    ),
    leg(
      'recipientMigration',
      ['bun', 'test', '--timeout', '30000', 'src/postgres/postgres-migrate-recipients.test.ts'],
      { BOTTEGA_TEST_RECIPIENT_MIGRATION_URL: recipientMigrationUrl },
    ),
    leg(
      'hostedTaskIdMigration',
      [
        'bun',
        'test',
        '--timeout',
        '30000',
        'src/postgres/postgres-migrate-hosted-task-ids.test.ts',
      ],
      { BOTTEGA_TEST_HOSTED_TASK_ID_MIGRATION_URL: hostedTaskIdMigrationUrl },
    ),
  ]
}

function upgradeLegs({ port }: Fixture): Leg[] {
  const hubProjectIdentityMigrationUrl = `postgres://${RECORD_OWNER_ROLE}:owner-password@127.0.0.1:${port}/hub_project_identity_migration`
  const runTaskReferenceMigrationUrl = `postgres://${RECORD_OWNER_ROLE}:owner-password@127.0.0.1:${port}/run_task_reference_migration`
  const runOwnerMigrationUrl = `postgres://${RECORD_OWNER_ROLE}:owner-password@127.0.0.1:${port}/run_owner_migration`
  const configAccessMigrationUrl = `postgres://${RECORD_OWNER_ROLE}:owner-password@127.0.0.1:${port}/config_access_migration`
  const workflowGenerationMigrationUrl = `postgres://postgres:postgres@127.0.0.1:${port}/workflow_generation_migration`
  const routingEvidenceMigrationUrl = `postgres://postgres:postgres@127.0.0.1:${port}/routing_evidence_migration`
  return [
    leg(
      'workflowGenerationMigration',
      [
        'bun',
        'test',
        '--timeout',
        '30000',
        'src/postgres/postgres-migrate-workflow-generation.test.ts',
      ],
      { BOTTEGA_TEST_WORKFLOW_GENERATION_MIGRATION_URL: workflowGenerationMigrationUrl },
    ),
    leg(
      'routingEvidenceMigration',
      [
        'bun',
        'test',
        '--timeout',
        '30000',
        'src/postgres/postgres-migrate-routing-evidence-sequence.test.ts',
      ],
      { BOTTEGA_TEST_ROUTING_EVIDENCE_MIGRATION_URL: routingEvidenceMigrationUrl },
    ),
    leg(
      'hubProjectIdentityMigration',
      [
        'bun',
        'test',
        '--timeout',
        '30000',
        'src/postgres/postgres-migrate-hub-project-identity.test.ts',
      ],
      { BOTTEGA_TEST_HUB_PROJECT_IDENTITY_MIGRATION_URL: hubProjectIdentityMigrationUrl },
    ),
    leg(
      'runTaskReferenceMigration',
      [
        'bun',
        'test',
        '--timeout',
        '30000',
        'src/record/record-sync-service-run-task-backfill.test.ts',
      ],
      { BOTTEGA_TEST_RUN_TASK_REFERENCE_MIGRATION_URL: runTaskReferenceMigrationUrl },
    ),
    leg(
      'runOwnerMigration',
      [
        'bun',
        'test',
        '--timeout',
        '30000',
        'src/record/record-sync-service-run-owner-backfill.test.ts',
      ],
      { BOTTEGA_TEST_RUN_OWNER_MIGRATION_URL: runOwnerMigrationUrl },
    ),
    leg(
      'configAccessMigration',
      ['bun', 'test', '--timeout', '30000', 'src/record/record-config-access-backfill.test.ts'],
      { BOTTEGA_TEST_CONFIG_ACCESS_MIGRATION_URL: configAccessMigrationUrl },
    ),
  ]
}

function catalogueLegs({ port }: Fixture): Leg[] {
  const docRevisionMigrationUrl = `postgres://${RECORD_OWNER_ROLE}:owner-password@127.0.0.1:${port}/doc_revision_migration`
  const docRevisionMigrationSuperuserUrl = `postgres://postgres:postgres@127.0.0.1:${port}/doc_revision_migration`
  const docAuthorMigrationUrl = `postgres://${RECORD_OWNER_ROLE}:owner-password@127.0.0.1:${port}/doc_author_migration`
  const docAuthorMigrationSuperuserUrl = `postgres://postgres:postgres@127.0.0.1:${port}/doc_author_migration`
  const workflowCatalogueUrl = `postgres://postgres:postgres@127.0.0.1:${port}/workflow_catalogue`
  const lensCatalogueUrl = `postgres://postgres:postgres@127.0.0.1:${port}/lens_catalogue`
  const portCatalogueUrl = `postgres://postgres:postgres@127.0.0.1:${port}/port_catalogue`
  return [
    leg(
      'docRevisionMigration',
      [
        'bun',
        'test',
        '--timeout',
        '30000',
        'src/postgres/postgres-migrate-doc-latest-revision.test.ts',
      ],
      {
        BOTTEGA_TEST_DOC_REVISION_MIGRATION_URL: docRevisionMigrationUrl,
        BOTTEGA_TEST_DOC_REVISION_MIGRATION_SUPERUSER_URL: docRevisionMigrationSuperuserUrl,
      },
    ),
    leg(
      'docAuthorMigration',
      [
        'bun',
        'test',
        '--timeout',
        '30000',
        'src/postgres/postgres-migrate-doc-revision-author.test.ts',
      ],
      {
        BOTTEGA_TEST_DOC_AUTHOR_MIGRATION_URL: docAuthorMigrationUrl,
        BOTTEGA_TEST_DOC_AUTHOR_MIGRATION_SUPERUSER_URL: docAuthorMigrationSuperuserUrl,
      },
    ),
    leg(
      'workflowCatalogue',
      [
        'bun',
        'test',
        '--timeout',
        '30000',
        'src/record/record-workflow-catalogue-postgres.test.ts',
      ],
      { BOTTEGA_TEST_WORKFLOW_CATALOGUE_URL: workflowCatalogueUrl },
    ),
    leg(
      'lensCatalogue',
      ['bun', 'test', '--timeout', '30000', 'src/record/record-lens-catalogue-postgres.test.ts'],
      { BOTTEGA_TEST_LENS_CATALOGUE_URL: lensCatalogueUrl },
    ),
    leg(
      'portCatalogue',
      ['bun', 'test', '--timeout', '30000', 'src/record/record-port-catalogue-postgres.test.ts'],
      { BOTTEGA_TEST_PORT_CATALOGUE_URL: portCatalogueUrl },
    ),
  ]
}

function fixtureLegs({ port, container, falsifyMode }: Fixture): Leg[] {
  const ownerUrl = `postgres://${RECORD_OWNER_ROLE}:owner-password@127.0.0.1:${port}/postgres`
  const actorUrl = `postgres://${RECORD_ACTOR_ROLE}:actor-password@127.0.0.1:${port}/postgres`
  const authUrl = `postgres://${RECORD_AUTH_ROLE}:auth-password@127.0.0.1:${port}/postgres`
  const configWrapsSetupUrl = `postgres://${RECORD_OWNER_ROLE}:owner-password@127.0.0.1:${port}/config_wraps`
  const configWrapsUrl = `postgres://${RECORD_ACTOR_ROLE}:actor-password@127.0.0.1:${port}/config_wraps`
  return [
    leg(
      'cleanRecordPool',
      ['bun', 'test', '--timeout', '30000', 'src/record/record-pool-postgres.test.ts'],
      { BOTTEGA_TEST_RECORD_POOL_URL: actorUrl },
    ),
    leg(
      'configWraps',
      ['bun', 'test', '--timeout', '30000', 'src/record/record-config-wraps-postgres.test.ts'],
      {
        BOTTEGA_TEST_RECORD_CONFIG_WRAPS_URL: configWrapsUrl,
        BOTTEGA_TEST_RECORD_CONFIG_WRAPS_SETUP_URL: configWrapsSetupUrl,
      },
    ),
    leg(
      'databaseTemplate',
      ['bun', 'test', '--timeout', '30000', 'src/recipe/database-template-postgres.test.ts'],
      {
        BOTTEGA_TEST_POSTGRES_URL: `postgres://postgres:postgres@127.0.0.1:${port}/postgres`,
      },
    ),
    leg('rls', ['bun', 'test', '--timeout', '30000', 'src/postgres/postgres-migrate-rls.test.ts'], {
      BOTTEGA_TEST_POSTGRES_CONTAINER: container,
      BOTTEGA_RECORD_MIGRATE_URL: ownerUrl,
      BOTTEGA_RECORD_URL: actorUrl,
      RECORD_AUTH_DATABASE_URL: authUrl,
      BOTTEGA_TEST_POSTGRES_FALSIFY: falsifyMode,
    }),
  ]
}

function recordLegs({ port, container }: Fixture): Leg[] {
  const ownerUrl = `postgres://${RECORD_OWNER_ROLE}:owner-password@127.0.0.1:${port}/postgres`
  const actorUrl = `postgres://${RECORD_ACTOR_ROLE}:actor-password@127.0.0.1:${port}/postgres`
  return [
    leg(
      'readOnlyMembership',
      ['bun', 'test', '--timeout', '30000', 'src/postgres/postgres-migrate-read-only.test.ts'],
      {
        BOTTEGA_TEST_POSTGRES_CONTAINER: container,
        BOTTEGA_RECORD_MIGRATE_URL: ownerUrl,
        BOTTEGA_RECORD_URL: actorUrl,
      },
    ),
    leg('remigrate', ['bun', 'src/cli/orch.ts', 'record', 'migrate'], {
      BOTTEGA_RECORD_API_URL: RECORD_API_URL,
      BOTTEGA_RECORD_MIGRATE_URL: ownerUrl,
    }),
    leg(
      'lifecycle',
      ['bun', 'test', '--timeout', '30000', 'src/record/record-lifecycle-postgres.test.ts'],
      {
        BOTTEGA_TEST_POSTGRES_CONTAINER: container,
        BOTTEGA_TEST_LIFECYCLE_URL: actorUrl,
      },
    ),
    leg(
      'catalogueImport',
      ['bun', 'test', '--timeout', '30000', 'src/record/record-catalogue-import-postgres.test.ts'],
      {
        BOTTEGA_TEST_CATALOGUE_IMPORT_URL: actorUrl,
        BOTTEGA_TEST_CATALOGUE_IMPORT_SETUP_URL: `postgres://postgres:postgres@127.0.0.1:${port}/postgres`,
      },
    ),
    leg(
      'outsideIntake',
      ['bun', 'test', '--timeout', '30000', 'src/record/record-outside-intake-postgres.test.ts'],
      {
        BOTTEGA_TEST_CATALOGUE_IMPORT_URL: actorUrl,
        BOTTEGA_TEST_CATALOGUE_IMPORT_SETUP_URL: `postgres://postgres:postgres@127.0.0.1:${port}/postgres`,
      },
    ),
    leg(
      'hubStatusEventObservation',
      [
        'bun',
        '--cwd',
        '../hub',
        'test',
        '--timeout',
        '30000',
        './src/hosted-push-changes-status-event.test.ts',
      ],
      { BOTTEGA_TEST_POSTGRES_URL: `postgres://postgres:postgres@127.0.0.1:${port}/postgres` },
    ),
    leg(
      'docCreateCollision',
      ['bun', 'test', '--timeout', '30000', 'src/record/record-docs-create-collision.test.ts'],
      {
        BOTTEGA_TEST_POSTGRES_URL: `postgres://postgres:postgres@127.0.0.1:${port}/postgres`,
        BOTTEGA_RECORD_URL: actorUrl,
      },
    ),
    leg(
      'docResumeWrite',
      ['bun', 'test', '--timeout', '30000', 'src/doc/doc-resume-write.test.ts'],
      {
        BOTTEGA_TEST_POSTGRES_URL: `postgres://postgres:postgres@127.0.0.1:${port}/postgres`,
        BOTTEGA_RECORD_URL: actorUrl,
      },
    ),
    leg(
      'runTaskReference',
      ['bun', 'test', '--timeout', '30000', 'src/record/record-sync-service.test.ts'],
      {
        BOTTEGA_TEST_POSTGRES_URL: `postgres://postgres:postgres@127.0.0.1:${port}/postgres`,
        BOTTEGA_RECORD_URL: actorUrl,
      },
    ),
  ]
}

function evidenceLegs({ port, container, sourceOrchDb, sourceHubDb }: Fixture): Leg[] {
  const ownerUrl = `postgres://${RECORD_OWNER_ROLE}:owner-password@127.0.0.1:${port}/postgres`
  const actorUrl = `postgres://${RECORD_ACTOR_ROLE}:actor-password@127.0.0.1:${port}/postgres`
  const authUrl = `postgres://${RECORD_AUTH_ROLE}:auth-password@127.0.0.1:${port}/postgres`
  return [
    leg(
      'routingEvidence',
      ['bun', 'test', '--timeout', '30000', 'src/record/record-routing-evidence.test.ts'],
      {
        BOTTEGA_TEST_POSTGRES_URL: `postgres://postgres:postgres@127.0.0.1:${port}/postgres`,
        BOTTEGA_RECORD_URL: actorUrl,
      },
    ),
    leg(
      'sshHosts',
      ['bun', 'test', '--timeout', '30000', 'src/record/record-api-ssh-host-contract.test.ts'],
      {
        BOTTEGA_TEST_POSTGRES_URL: `postgres://postgres:postgres@127.0.0.1:${port}/postgres`,
        BOTTEGA_RECORD_URL: actorUrl,
      },
    ),
    leg(
      'jsonbBinding',
      ['bun', 'test', '--timeout', '30000', 'src/postgres/postgres-migrate-jsonb-binding.test.ts'],
      {
        BOTTEGA_TEST_POSTGRES_URL: `postgres://postgres:postgres@127.0.0.1:${port}/postgres`,
        BOTTEGA_RECORD_URL: actorUrl,
      },
    ),
    leg('evidence', ['bun', 'run', '--cwd', '../hub', 'test:postgres'], {
      BOTTEGA_TEST_POSTGRES_URL: `postgres://postgres:postgres@127.0.0.1:${port}/postgres`,
      BOTTEGA_RECORD_URL: actorUrl,
      RECORD_AUTH_DATABASE_URL: authUrl,
    }),
    leg(
      'liveImport',
      [
        'bun',
        'test',
        '--timeout',
        String(LIVE_COPY_PHASE_TIMEOUT_MS),
        'src/postgres/postgres-import.test.ts',
      ],
      {
        BOTTEGA_TEST_POSTGRES_CONTAINER: container,
        BOTTEGA_TEST_POSTGRES_URL: `postgres://postgres:postgres@127.0.0.1:${port}/postgres`,
        BOTTEGA_RECORD_MIGRATE_URL: ownerUrl,
        BOTTEGA_RECORD_URL: actorUrl,
        RECORD_AUTH_DATABASE_URL: authUrl,
        BOTTEGA_TEST_SOURCE_ORCH_DB: sourceOrchDb,
        BOTTEGA_TEST_SOURCE_HUB_DB: sourceHubDb,
      },
    ),
  ]
}

export function postgresLegs(
  fixture: Fixture,
  options: { part?: PostgresPart; withoutLiveImport?: boolean } = {},
): Leg[] {
  const migrations = [
    ...migrationLegs(fixture),
    ...accessMigrationLegs(fixture),
    ...upgradeLegs(fixture),
  ]
  const legs = [
    ...migrations,
    ...catalogueLegs(fixture),
    ...fixtureLegs(fixture),
    ...recordLegs(fixture),
    ...evidenceLegs(fixture),
  ]
  const rlsIndex = legs.findIndex(({ name }) => name === 'rls')
  return legs.filter(({ name }, index) => {
    if (options.part === 'rls') return name === 'rls'
    if (options.part === 'migrations' && index >= migrations.length) return false
    if (options.part === 'record' && (index < migrations.length || name === 'rls')) return false
    if (fixture.falsifyMode && (index > rlsIndex || name === 'databaseTemplate')) return false
    if (options.withoutLiveImport && name === 'liveImport') return false
    return true
  })
}
