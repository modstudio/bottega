// concern: user-canon-commands
/** Knows user canon import and hydration command semantics. Must not know runs, routing, transports, the CLI, or worktrees. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { Finding } from '../../../shared/ratchet.ts'
import { resolveRunsDirectory } from '../../../shared/state-directory.ts'
import { importCanon } from '../doc/canon-import.ts'
import { nonCurrentCanonCollisionRefusal } from '../doc/canon-import-collision.ts'
import {
  authoritativeCanonImportHistory,
  readDocs as listDocs,
} from '../doc/doc-authoritative-read.ts'
import { canonFindingWarnings, userCanonWriteTargets } from '../doc/doc-write-allowed.ts'
import { signedInDocOwner } from '../doc/docs.ts'
import { packProjects } from '../doc/pack-projects.ts'
import { projectsIncludingRetired } from '../project/projects.ts'
import { agentRows } from '../agent/agent-registry.ts'
import { isOrchWorkerProcess } from '../run/run-process.ts'
import { neededHarnesses } from '../setup/harness-install-prerequisites.ts'
import { assertCurrentMachineHomeWriteAuthority } from '../settings/settings-machine-write-authority.ts'
import { planCanonImport } from './canon-import-policy.ts'
import {
  stripUserCanonManagedMarker,
  stripUserCanonReferenceIndex,
  userCanonHarnessInUse,
} from './user-canon-home.ts'
import {
  applyUserCanonHomePlans,
  collectUserCanonHome,
  decideUserCanonHomePlanApplication,
  emptyUserCanonStoreRefusal,
  planUserCanonHome,
  type UserCanonHomePlan,
  userCanonHomeInstallationStatus,
  userCanonHomeOverridesStatus,
  userCanonHomePlanDrift,
  userCanonHomesFromEnvironment,
} from './user-canon-home-files.ts'

type UserCanonFlags = { has(name: string): boolean }
type UserCanonPresentation = {
  log(...values: unknown[]): void
  exitCode(code: number): void
}

function applicableUserCanonHomePlans(
  decision: ReturnType<typeof decideUserCanonHomePlanApplication>,
): UserCanonHomePlan[] {
  if (decision.action === 'apply') return decision.plans
  throw new Error(emptyUserCanonStoreRefusal())
}

function printFindings(findings: Finding[], log: (...values: unknown[]) => void): void {
  if (!findings.length) {
    log('findings: none')
    return
  }
  const grouped = Map.groupBy(findings, (finding) => finding.rule)
  log('findings')
  for (const [rule, rows] of [...grouped].sort(([a], [b]) => a.localeCompare(b))) {
    log(`  ${rule} (${rows.length})`)
    for (const finding of rows) log(`    ${finding.file}:${finding.line}  ${finding.message}`)
  }
}

function assertUserCanonHydrateWriteAuthority(
  flags: UserCanonFlags,
  homes: ReturnType<typeof userCanonHomesFromEnvironment>,
): void {
  if (flags.has('check') || flags.has('dry-run')) return
  assertCurrentMachineHomeWriteAuthority(
    `doc canon hydrate --user${flags.has('adopt') ? ' --adopt' : ''}`,
    homes.map((home) => home.path),
  )
}

function assertUserCanonHydrateFlags(flags: UserCanonFlags): void {
  if (flags.has('force')) {
    throw new Error(`unknown flag for ${PLATFORM_SLUG} doc canon hydrate --user: --force`)
  }
}

function assertUserCanonHydrateOperator(flags: UserCanonFlags, workerProcess: () => boolean): void {
  if (flags.has('check') || flags.has('dry-run') || !workerProcess()) return
  throw new Error(
    `refusing doc canon hydrate --user from an orchestrator worker run; an operator must run ${PLATFORM_SLUG} doc canon hydrate --user`,
  )
}

export async function userCanonImportCommand(
  flags: UserCanonFlags,
  presentation: UserCanonPresentation,
): Promise<void> {
  const owner = await signedInDocOwner()
  const claudeHome = userCanonHomesFromEnvironment(
    process.env,
    resolveRunsDirectory(process.env),
  )[0]!
  const files = collectUserCanonHome(claudeHome)
  if (files.length === 0) {
    throw new Error(`refusing user canon import: no canon files found under ${claudeHome.path}`)
  }
  const rows = files.map(({ slug, text }) => ({
    slug,
    body: stripUserCanonReferenceIndex(stripUserCanonManagedMarker(text)),
  }))
  const allUserRows = await listDocs({ scope: 'canon', subject: null, owner })
  const collision = nonCurrentCanonCollisionRefusal({
    rows: allUserRows,
    desiredSlugs: rows.map((row) => row.slug),
    address: { kind: 'user' },
  })
  if (collision) throw new Error(collision)
  const currentRows = allUserRows.filter((row) => row.status === 'current')
  const hasHistory = await authoritativeCanonImportHistory({ kind: 'user', owner })
  const global = (await listDocs({ scope: 'canon', subject: null, status: 'current' })).map(
    ({ slug, body }) => ({
      slug,
      body,
    }),
  )
  const surroundings = await Promise.all(
    userCanonWriteTargets(packProjects(projectsIncludingRetired())).map(async (project) => ({
      global,
      project: project
        ? (await listDocs({ scope: 'canon', subject: project.name, status: 'current' })).map(
            ({ slug, body }) => ({
              slug,
              body,
            }),
          )
        : [],
    })),
  )
  const preview = planCanonImport({
    address: { kind: 'user' },
    current: currentRows.map(({ slug, body }) => ({ slug, body })),
    desired: rows,
    hasHistory,
    surroundings,
  })

  for (const row of rows) presentation.log(`write ${row.slug}`)
  for (const slug of preview.deletionSlugs) presentation.log(`delete ${slug}`)
  if (flags.has('dry-run')) {
    printFindings(preview.findings, presentation.log)
    if (preview.refusal) {
      presentation.log(
        preview.refusal === 'empty'
          ? 'refusing user canon import: desired canon set is empty'
          : 'refusing user canon import: introduced canon findings',
      )
      presentation.exitCode(1)
      return
    }
    presentation.log(
      `would import ${rows.length} canon rows, remove ${preview.deletionSlugs.length}`,
    )
    return
  }

  if (preview.refusal === 'empty') {
    throw new Error('refusing user canon import: desired canon set is empty')
  }
  if (preview.refusal === 'findings') {
    throw new Error('refusing user canon import: introduced canon findings')
  }

  const reason = 'imported from Claude home'
  const imported = await importCanon({
    address: { kind: 'user', owner },
    rows: rows.map((row) => ({ ...row, title: row.slug })),
    reason,
  })
  const result = {
    ...imported,
    writeWarnings: [...canonFindingWarnings(preview.findings), ...(imported.writeWarnings ?? [])],
  }
  for (const warning of result.writeWarnings ?? []) presentation.log(`warning: ${warning}`)
  printFindings(result.findings, presentation.log)
  presentation.log(`imported ${result.rows.length} canon rows, removed ${result.deletions.length}`)
  if (result.bootstrap) {
    presentation.log(
      `empty user canon store: bypassed introduced-findings comparison (${result.findings.length} findings)`,
    )
  }
}

export async function userCanonHydrateCommand(
  flags: UserCanonFlags,
  presentation: UserCanonPresentation,
  workerProcess = () => isOrchWorkerProcess(process.env, process.pid),
): Promise<void> {
  assertUserCanonHydrateFlags(flags)
  const homes = userCanonHomesFromEnvironment(process.env, resolveRunsDirectory(process.env))
  assertUserCanonHydrateOperator(flags, workerProcess)
  assertUserCanonHydrateWriteAuthority(flags, homes)
  const owner = await signedInDocOwner()
  const overrideStatus = userCanonHomeOverridesStatus(homes)
  if (overrideStatus) presentation.log(overrideStatus)
  const rows = await listDocs({ scope: 'canon', subject: null, owner, status: 'current' })
  const inUse = neededHarnesses(agentRows()).map(({ harness }) => harness)
  const targetedHomes = homes.filter((home) => {
    if (userCanonHarnessInUse(home.mapping.harness, inUse)) return true
    presentation.log(`${home.mapping.harness} ${home.path}: skipped; harness not in use`)
    return false
  })
  const plans = targetedHomes
    .filter((home) => {
      const status = userCanonHomeInstallationStatus(home)
      if (status) presentation.log(status)
      return home.installed
    })
    .map((home) =>
      planUserCanonHome({
        home,
        rows,
        files: collectUserCanonHome(home),
        adopt: flags.has('adopt'),
      }),
    )
  const decision = decideUserCanonHomePlanApplication(rows.length, plans)
  const applicablePlans = applicableUserCanonHomePlans(decision)
  for (const plan of applicablePlans) {
    for (const row of plan.writes) presentation.log(`write ${row.path}`)
    for (const row of plan.adopts) presentation.log(`adopt ${row.path}`)
    for (const row of plan.deletes) presentation.log(`delete ${row.path}`)
  }
  const count = applicablePlans.reduce((sum, plan) => sum + userCanonHomePlanDrift(plan), 0)
  if (flags.has('check')) {
    if (count) presentation.exitCode(1)
    return
  }
  const dryRun = flags.has('dry-run')
  const result = applyUserCanonHomePlans(applicablePlans, process.env, dryRun)
  for (const path of result.backups) presentation.log(`backup ${path}`)
  for (const failure of result.cleanupFailures) {
    presentation.log(`quarantine cleanup failed; committed hydrate retained ${failure}`)
  }
  presentation.log(`${dryRun ? 'would hydrate' : 'hydrated'} ${count} paths`)
}
