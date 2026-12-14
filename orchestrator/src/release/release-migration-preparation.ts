// concern: release migration preparation
/** Gathers migration-set facts, renders the refusal, and prepares a hosted deploy in installed code. */

import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  operatorCredentialPath,
  RECORD_MIGRATE_OPERATOR_CREDENTIAL,
} from '../../../shared/operator-credentials.ts'
import { renderOverrideEntry } from '../../../shared/override-vocabulary.ts'
import { recordMigrationSetHashFrom } from '../../../shared/record-migration-set.ts'
import { refusal, renderRefusal } from '../../../shared/refusal.ts'
import { resolveOperatorCredential } from '../config/operator-credential.ts'
import { postgresMigrationsFolder } from '../postgres/postgres-migrate.ts'
import { recordMigrateService } from '../record/record-migrate-service.ts'
import { passRefusal } from '../refusal-override/refusal-override-pass.ts'
import { overrideRemedy } from '../refusal-override/refusal-override-policy.ts'
import { releaseMigrationSetDecision } from './release-migration-set-decision.ts'

const RELEASE_MIGRATION_SET_REFUSAL = 'release.migration-set-unreadable' as const
const DEPLOY_PREPARED_MARKER = 'BOTTEGA_DEPLOY_PREPARED' as const

type ReleaseEnvironment = Record<string, string | undefined>

export type MigrationPreparationDependencies = {
  installedFolder: () => string
  hashFolder: typeof recordMigrationSetHashFrom
  resolveCredential: typeof resolveOperatorCredential
  migrateFolder: typeof recordMigrateService
  pass: typeof passRefusal
}

const migrationPreparationDependencies: MigrationPreparationDependencies = {
  installedFolder: postgresMigrationsFolder,
  hashFolder: recordMigrationSetHashFrom,
  resolveCredential: resolveOperatorCredential,
  migrateFolder: recordMigrateService,
  pass: passRefusal,
}

export function isHostedRelease(environment: ReleaseEnvironment): boolean {
  return (
    environment.BOTTEGA_RELEASE_PROJECT === PLATFORM_SLUG &&
    (environment.BOTTEGA_RELEASE_RUNG === 'hosted-api' ||
      environment.BOTTEGA_RELEASE_RUNG === 'hosted-hub')
  )
}

function candidateFolder(cwd: string): string {
  return join(cwd, 'shared', 'record', 'migrations')
}

function migrationSetDecision(cwd: string, dependencies: MigrationPreparationDependencies) {
  return releaseMigrationSetDecision({
    installedHash: dependencies.hashFolder(dependencies.installedFolder()),
    candidateHash: dependencies.hashFolder(candidateFolder(cwd)),
  })
}

function migrationSetUnreadableRefusal(environment: ReleaseEnvironment): string {
  const rung = environment.BOTTEGA_RELEASE_RUNG ?? '<rung>'
  const commit = environment.BOTTEGA_RELEASE_COMMIT ?? '<sha>'
  return renderRefusal(
    refusal(
      'release.migration-set-unreadable',
      `the installed release process cannot prove it can apply the candidate's record migration set for ${rung}`,
      [
        { kind: 'command', argv: [PLATFORM_SLUG, 'machine', 'update'] },
        {
          kind: 'edit',
          text:
            `machine update refuses until the rung proves the commit; the user breaks the circle with ` +
            `${renderOverrideEntry({ bin: PLATFORM_SLUG, code: RELEASE_MIGRATION_SET_REFUSAL, followedBy: 'release run' })} ${PLATFORM_SLUG} --rung ${rung} --at ${commit}; ` +
            overrideRemedy('release.migration-set-unreadable').text,
        },
      ],
    ),
  )
}

export type ReleaseMigrationAdmission =
  | { ok: true; environment: ReleaseEnvironment }
  | { ok: false; refusal: string }

/** Check in the parent process, where the command's one ambient override is still available. */
export function admitReleaseMigration(
  cwd: string,
  environment: ReleaseEnvironment,
  partial: Partial<MigrationPreparationDependencies> = {},
): ReleaseMigrationAdmission {
  const preparedEnvironment = { ...environment }
  delete preparedEnvironment[DEPLOY_PREPARED_MARKER]
  if (!isHostedRelease(preparedEnvironment)) return { ok: true, environment: preparedEnvironment }
  const dependencies = { ...migrationPreparationDependencies, ...partial }
  let readable = false
  try {
    readable = migrationSetDecision(cwd, dependencies).action === 'apply'
  } catch {
    readable = false
  }
  if (readable) {
    return { ok: true, environment: preparedEnvironment }
  }
  const subject = {
    kind: 'release-rung',
    id: `${preparedEnvironment.BOTTEGA_RELEASE_PROJECT}:${preparedEnvironment.BOTTEGA_RELEASE_RUNG}@${preparedEnvironment.BOTTEGA_RELEASE_COMMIT}`,
  }
  if (!dependencies.pass(RELEASE_MIGRATION_SET_REFUSAL, subject)) {
    return { ok: false, refusal: migrationSetUnreadableRefusal(preparedEnvironment) }
  }
  return {
    ok: true,
    environment: { ...preparedEnvironment, [DEPLOY_PREPARED_MARKER]: '1' },
  }
}

/** Resolve and migrate in installed code; only then mark the candidate deploy as prepared. */
export async function prepareHostedRelease(
  cwd: string,
  environment: ReleaseEnvironment,
  notice: (line: string) => void,
  partial: Partial<MigrationPreparationDependencies> = {},
): Promise<ReleaseEnvironment> {
  if (!isHostedRelease(environment)) return environment
  const dependencies = { ...migrationPreparationDependencies, ...partial }
  const overridePassed = environment[DEPLOY_PREPARED_MARKER] === '1'
  let readable = false
  try {
    readable = migrationSetDecision(cwd, dependencies).action === 'apply'
  } catch {
    readable = false
  }
  if (!readable && !overridePassed) {
    throw new Error(migrationSetUnreadableRefusal(environment))
  }
  const credential = RECORD_MIGRATE_OPERATOR_CREDENTIAL
  const value = await dependencies.resolveCredential(
    credential.identity,
    credential.overrideVariable,
  )
  if (!value) {
    throw new Error(
      `credential ${operatorCredentialPath(credential)} is missing; set it with ${PLATFORM_SLUG} config set ${operatorCredentialPath(credential)} --project ${PLATFORM_SLUG}`,
    )
  }
  await dependencies.migrateFolder(value, { log: notice }, candidateFolder(cwd))
  const preparedEnvironment: ReleaseEnvironment = {
    ...environment,
    [DEPLOY_PREPARED_MARKER]: '1',
  }
  delete preparedEnvironment[RECORD_MIGRATE_OPERATOR_CREDENTIAL.overrideVariable]
  return preparedEnvironment
}
