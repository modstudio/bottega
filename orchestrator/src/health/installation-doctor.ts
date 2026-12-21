// concern: installation-doctor
/** Reports installation identity, runtime prerequisites, and setup-owned integrations. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { type InstallationKind, installationIdentity } from '../../../shared/install-root.ts'
import type { MachineLevel } from '../../../shared/machine-config.ts'
import { cliVersionAt } from '../agent/cli-version.ts'
import { DATABASE_RESOLUTION, DB_PATH, databaseOpenMode, db } from '../database/db.ts'
import { runTaskReferenceDoctorLine } from '../run/run-task-linking.ts'
import { developerNodeDoctorLines } from '../setup/developer-node.ts'
import { reportBrowserToolsDoctor } from './browser-tools-doctor.ts'
import { reportClaudeSigninDoctor } from './claude-signin-doctor.ts'
import type { DoctorReporter } from './doctor-reporter.ts'
import { launchAgentDoctorReport } from './launch-agent-doctor.ts'
import { linuxHostDoctorReport } from './linux-host-doctor.ts'

async function reportDatabaseStatus(log: DoctorReporter['log']): Promise<void> {
  db()
  log(`database       ${DB_PATH}`)
  log(`open mode      ${databaseOpenMode()}`)
  const { expectedSchemaHash, canonicalSchemaHash, schemaVersionLabel } = await import(
    '../database/migrations.ts'
  )
  log(`schema hash    ${canonicalSchemaHash(db()) === expectedSchemaHash() ? 'match' : 'DRIFT'}`)
  log(`schema version ${schemaVersionLabel(db())}`)
  const resolution = DATABASE_RESOLUTION()
  log(`resolved by    ${resolution.method}`)
  if (resolution.registeredPath && resolution.registeredPath !== DB_PATH)
    log(`registered     ${resolution.registeredPath}  (resolved path won)`)
  log(await runTaskReferenceDoctorLine())
}

export async function reportInstallationStatus(
  presentation: Pick<DoctorReporter, 'log' | 'exitCode'>,
  machineLevel: MachineLevel,
  relativePathsRequired: boolean | null = null,
): Promise<void> {
  const { log, exitCode } = presentation
  await reportDatabaseStatus(log)
  let installationKind: InstallationKind | null = null
  try {
    installationKind = installationIdentity(import.meta.dir, {}).kind
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log(`installation   identity unreadable — ${message}`)
    exitCode(1)
  }
  const nodePath = Bun.which('node', { PATH: process.env.PATH })
  const nodeVersion = cliVersionAt(nodePath)
  for (const line of developerNodeDoctorLines(installationKind, nodePath, nodeVersion)) log(line)
  const pythonPath = Bun.which('python3', { PATH: process.env.PATH })
  if (pythonPath) log(`python3        ${pythonPath}`)
  else {
    log(`python3        MISSING — install Python 3, then re-run ${PLATFORM_SLUG} machine doctor`)
    exitCode(1)
  }
  const launchAgents = await launchAgentDoctorReport(
    process.platform,
    undefined,
    installationKind,
    machineLevel,
  )
  for (const line of launchAgents.lines) log(line)
  if (launchAgents.failed) exitCode(1)
  const linuxHost = linuxHostDoctorReport(
    process.platform,
    installationKind,
    machineLevel,
    undefined,
    relativePathsRequired,
  )
  for (const line of linuxHost.lines) log(line)
  if (linuxHost.failed) exitCode(1)
  reportBrowserToolsDoctor(presentation)
  await reportClaudeSigninDoctor(presentation)
}
