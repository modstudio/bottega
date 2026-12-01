// concern: setup environment migration policy
/** The finite set of legacy process-environment names Bottega has owned. */

const LEGACY_ENVIRONMENT_NAME_PAIRS = [
  ['HUB_DB', 'BOTTEGA_HUB_DB'],
  ['HUB_HOSTED_URL', 'BOTTEGA_HOSTED_URL'],
  ['HUB_ORCH', 'BOTTEGA_ORCH'],
  ['HUB_PORT', 'BOTTEGA_HUB_PORT'],
  ['HUB_PROJECT_ROOT', 'BOTTEGA_PROJECT_ROOT'],
  ['HUB_RECORD_API_URL', 'BOTTEGA_RECORD_API_URL'],
  ['HUB_RECORD_DATABASE_URL', 'BOTTEGA_RECORD_DATABASE_URL'],
  ['HUB_REPORT_DELIVERY_ENABLED', 'BOTTEGA_REPORT_DELIVERY_ENABLED'],
  ['HUB_TEST_DUPLICATE_DELAY_MS', 'BOTTEGA_TEST_DUPLICATE_DELAY_MS'],
  ['HUB_TEST_DUPLICATE_MARKER', 'BOTTEGA_TEST_DUPLICATE_MARKER'],
  ['HUB_TRANSCRIPT_ROOT', 'BOTTEGA_TRANSCRIPT_ROOT'],
  ['ORCH_ACP_BIN', 'BOTTEGA_ACP_BIN'],
  ['ORCH_ACP_TRACE', 'BOTTEGA_ACP_TRACE'],
  ['ORCH_AGENT', 'BOTTEGA_AGENT'],
  ['ORCH_ALLOC_TOKEN', 'BOTTEGA_ALLOC_TOKEN'],
  ['ORCH_ALLOWED_GIT_REF', 'BOTTEGA_ALLOWED_GIT_REF'],
  ['ORCH_ALLOW_AGENT', 'BOTTEGA_ALLOW_AGENT'],
  ['ORCH_ASK_TIMEOUT_MS', 'BOTTEGA_ASK_TIMEOUT_MS'],
  ['ORCH_ASK_URL', 'BOTTEGA_ASK_URL'],
  ['ORCH_BOARD_BIN', 'BOTTEGA_BOARD_BIN'],
  ['ORCH_BOARD_HOOK_STATE', 'BOTTEGA_BOARD_HOOK_STATE'],
  ['ORCH_CLONE_ROOT', 'BOTTEGA_CLONE_ROOT'],
  ['ORCH_CODEX_MODEL', 'BOTTEGA_CODEX_MODEL'],
  ['ORCH_DASHBOARD_CAPABILITY_PATH', 'BOTTEGA_DASHBOARD_CAPABILITY_PATH'],
  ['ORCH_DASHBOARD_CAPABILITY_TOKEN', 'BOTTEGA_DASHBOARD_CAPABILITY_TOKEN'],
  ['ORCH_DB', 'BOTTEGA_ORCHESTRATOR_DB'],
  ['ORCH_DB_APP', 'BOTTEGA_ORCHESTRATOR_DB_APP'],
  ['ORCH_DB_APP_V2', 'BOTTEGA_ORCHESTRATOR_DB_APP_V2'],
  ['ORCH_DB_AUDIT', 'BOTTEGA_ORCHESTRATOR_DB_AUDIT'],
  ['ORCH_DB_PATH', 'BOTTEGA_ORCHESTRATOR_DB_PATH'],
  ['ORCH_DB_WRITE', 'BOTTEGA_ORCHESTRATOR_DB_WRITE'],
  ['ORCH_DEPTH', 'BOTTEGA_DEPTH'],
  ['ORCH_DETACHED', 'BOTTEGA_DETACHED'],
  ['ORCH_DOCKER_INVENTORY_TIMEOUT_MS', 'BOTTEGA_DOCKER_INVENTORY_TIMEOUT_MS'],
  ['ORCH_DOCKER_REMOVAL_TIMEOUT_MS', 'BOTTEGA_DOCKER_REMOVAL_TIMEOUT_MS'],
  ['ORCH_EMBED_URL', 'BOTTEGA_EMBED_URL'],
  ['ORCH_EXEC_PATH', 'BOTTEGA_EXEC_PATH'],
  ['ORCH_GATE_BASE_COMMIT', 'BOTTEGA_GATE_BASE_COMMIT'],
  ['ORCH_GATE_PIDS', 'BOTTEGA_GATE_PIDS'],
  ['ORCH_GATE_TIMINGS', 'BOTTEGA_GATE_TIMINGS'],
  ['ORCH_GATE_TIMINGS_SIDECAR', 'BOTTEGA_GATE_TIMINGS_SIDECAR'],
  ['ORCH_GROK_MODEL', 'BOTTEGA_GROK_MODEL'],
  ['ORCH_GUARDED_GIT_COMMON_DIR', 'BOTTEGA_GUARDED_GIT_COMMON_DIR'],
  ['ORCH_HEARTBEAT_PROCESS_LIST', 'BOTTEGA_HEARTBEAT_PROCESS_LIST'],
  ['ORCH_HOST_SLOT_HELD', 'BOTTEGA_HOST_SLOT_HELD'],
  ['ORCH_IDLE_KILL_MS', 'BOTTEGA_IDLE_KILL_MS'],
  ['ORCH_IDLE_STALL_MS', 'BOTTEGA_IDLE_STALL_MS'],
  ['ORCH_IDLE_WARN_MS', 'BOTTEGA_IDLE_WARN_MS'],
  ['ORCH_INDEX', 'BOTTEGA_INDEX'],
  ['ORCH_LOCAL_BASE_URL', 'BOTTEGA_LOCAL_BASE_URL'],
  ['ORCH_LOCAL_MODEL', 'BOTTEGA_LOCAL_MODEL'],
  ['ORCH_LOCAL_WOL_MAC', 'BOTTEGA_LOCAL_WOL_MAC'],
  ['ORCH_MAIN_CHECKOUT', 'BOTTEGA_MAIN_CHECKOUT'],
  ['ORCH_MAIN_STACK_IDLE_STOP_AFTER_MS', 'BOTTEGA_MAIN_STACK_IDLE_STOP_AFTER_MS'],
  ['ORCH_MODEL_HOST_MODEL', 'BOTTEGA_MODEL_HOST_MODEL'],
  ['ORCH_MODEL_HOST_URL', 'BOTTEGA_MODEL_HOST_URL'],
  ['ORCH_MODEL_HOST_WOL_MAC', 'BOTTEGA_MODEL_HOST_WOL_MAC'],
  ['ORCH_MONITOR_CAPABILITY_PATH', 'BOTTEGA_MONITOR_CAPABILITY_PATH'],
  ['ORCH_MONITOR_CAPABILITY_TOKEN', 'BOTTEGA_MONITOR_CAPABILITY_TOKEN'],
  ['ORCH_OTHER', 'BOTTEGA_OTHER'],
  ['ORCH_PACK_BUDGET_READY', 'BOTTEGA_PACK_BUDGET_READY'],
  ['ORCH_PORTS_API_V2', 'BOTTEGA_PORTS_API_V2'],
  ['ORCH_PORTS_HUB', 'BOTTEGA_PORTS_HUB'],
  ['ORCH_RECORD_API_URL', 'BOTTEGA_RECORD_API_URL'],
  ['ORCH_RECORD_MIGRATE_URL', 'BOTTEGA_RECORD_MIGRATE_URL'],
  ['ORCH_RECORD_PASSWORD', 'BOTTEGA_RECORD_PASSWORD'],
  ['ORCH_RECORD_URL', 'BOTTEGA_RECORD_URL'],
  ['ORCH_RELEASE_COMMIT', 'BOTTEGA_RELEASE_COMMIT'],
  ['ORCH_RELEASE_PROJECT', 'BOTTEGA_RELEASE_PROJECT'],
  ['ORCH_RELEASE_ROLLBACK', 'BOTTEGA_RELEASE_ROLLBACK'],
  ['ORCH_RELEASE_RUNG', 'BOTTEGA_RELEASE_RUNG'],
  ['ORCH_RERANK_URL', 'BOTTEGA_RERANK_URL'],
  ['ORCH_RUNS', 'BOTTEGA_RUNS'],
  ['ORCH_RUN_ID', 'BOTTEGA_RUN_ID'],
  ['ORCH_RUN_LABEL', 'BOTTEGA_RUN_LABEL'],
  ['ORCH_RUN_NUMBER', 'BOTTEGA_RUN_NUMBER'],
  ['ORCH_RUN_TOKEN', 'BOTTEGA_RUN_TOKEN'],
  ['ORCH_SANDBOX', 'BOTTEGA_SANDBOX'],
  ['ORCH_SCORER', 'BOTTEGA_SCORER'],
  ['ORCH_SCRATCH', 'BOTTEGA_SCRATCH'],
  [
    'ORCH_TEST_BOARD_SHARED_SPACE_INVALID_MIGRATION_URL',
    'BOTTEGA_TEST_BOARD_SHARED_SPACE_INVALID_MIGRATION_URL',
  ],
  ['ORCH_TEST_BOARD_SHARED_SPACE_MIGRATION_URL', 'BOTTEGA_TEST_BOARD_SHARED_SPACE_MIGRATION_URL'],
  ['ORCH_TEST_CATALOGUE_IMPORT_SETUP_URL', 'BOTTEGA_TEST_CATALOGUE_IMPORT_SETUP_URL'],
  ['ORCH_TEST_CATALOGUE_IMPORT_URL', 'BOTTEGA_TEST_CATALOGUE_IMPORT_URL'],
  [
    'ORCH_TEST_DOC_AUTHOR_MIGRATION_SUPERUSER_URL',
    'BOTTEGA_TEST_DOC_AUTHOR_MIGRATION_SUPERUSER_URL',
  ],
  ['ORCH_TEST_DOC_AUTHOR_MIGRATION_URL', 'BOTTEGA_TEST_DOC_AUTHOR_MIGRATION_URL'],
  [
    'ORCH_TEST_DOC_REVISION_MIGRATION_SUPERUSER_URL',
    'BOTTEGA_TEST_DOC_REVISION_MIGRATION_SUPERUSER_URL',
  ],
  ['ORCH_TEST_DOC_REVISION_MIGRATION_URL', 'BOTTEGA_TEST_DOC_REVISION_MIGRATION_URL'],
  [
    'ORCH_TEST_HOSTED_PROJECT_CLEANUP_COLLISION_URL',
    'BOTTEGA_TEST_HOSTED_PROJECT_CLEANUP_COLLISION_URL',
  ],
  ['ORCH_TEST_HOSTED_PROJECT_CLEANUP_URL', 'BOTTEGA_TEST_HOSTED_PROJECT_CLEANUP_URL'],
  ['ORCH_TEST_HOSTED_TASK_ID_MIGRATION_URL', 'BOTTEGA_TEST_HOSTED_TASK_ID_MIGRATION_URL'],
  [
    'ORCH_TEST_HUB_PROJECT_IDENTITY_MIGRATION_URL',
    'BOTTEGA_TEST_HUB_PROJECT_IDENTITY_MIGRATION_URL',
  ],
  ['ORCH_TEST_LENS_CATALOGUE_URL', 'BOTTEGA_TEST_LENS_CATALOGUE_URL'],
  ['ORCH_TEST_LIFECYCLE_CHECKPOINT', 'BOTTEGA_TEST_LIFECYCLE_CHECKPOINT'],
  ['ORCH_TEST_LIFECYCLE_READY', 'BOTTEGA_TEST_LIFECYCLE_READY'],
  ['ORCH_TEST_LIFECYCLE_RELEASE', 'BOTTEGA_TEST_LIFECYCLE_RELEASE'],
  ['ORCH_TEST_PORT_CATALOGUE_URL', 'BOTTEGA_TEST_PORT_CATALOGUE_URL'],
  ['ORCH_TEST_POSTGRES_CONTAINER', 'BOTTEGA_TEST_POSTGRES_CONTAINER'],
  ['ORCH_TEST_POSTGRES_FALSIFY', 'BOTTEGA_TEST_POSTGRES_FALSIFY'],
  ['ORCH_TEST_POSTGRES_URL', 'BOTTEGA_TEST_POSTGRES_URL'],
  [
    'ORCH_TEST_PUBLIC_ROLE_MIGRATION_SUPERUSER_URL',
    'BOTTEGA_TEST_PUBLIC_ROLE_MIGRATION_SUPERUSER_URL',
  ],
  ['ORCH_TEST_PUBLIC_ROLE_MIGRATION_URL', 'BOTTEGA_TEST_PUBLIC_ROLE_MIGRATION_URL'],
  ['ORCH_TEST_RECIPIENT_MIGRATION_URL', 'BOTTEGA_TEST_RECIPIENT_MIGRATION_URL'],
  ['ORCH_TEST_REF_GUARD_CHECKPOINT', 'BOTTEGA_TEST_REF_GUARD_CHECKPOINT'],
  ['ORCH_TEST_REF_GUARD_READY', 'BOTTEGA_TEST_REF_GUARD_READY'],
  ['ORCH_TEST_SOURCE_HUB_DB', 'BOTTEGA_TEST_SOURCE_HUB_DB'],
  ['ORCH_TEST_SOURCE_ORCH_DB', 'BOTTEGA_TEST_SOURCE_ORCH_DB'],
  ['ORCH_TEST_THIN_OUTPUT_UNLINK_BEFORE_STAT', 'BOTTEGA_TEST_THIN_OUTPUT_UNLINK_BEFORE_STAT'],
  ['ORCH_TEST_WORKERS', 'BOTTEGA_TEST_WORKERS'],
  ['ORCH_TEST_WORKFLOW_CATALOGUE_URL', 'BOTTEGA_TEST_WORKFLOW_CATALOGUE_URL'],
  ['ORCH_TEST_WORKFLOW_GENERATION_MIGRATION_URL', 'BOTTEGA_TEST_WORKFLOW_GENERATION_MIGRATION_URL'],
  ['ORCH_TOKEN', 'BOTTEGA_TOKEN'],
  ['ORCH_TRANSPORT', 'BOTTEGA_TRANSPORT'],
] as const

export const ENVIRONMENT_ASSIGNMENT_PATTERN =
  /^(?:[ \t]*export[ \t]+)?([A-Z][A-Z0-9_]*)[ \t]*=/

const LEGACY_ENVIRONMENT_NAMES = new Map<string, string>(LEGACY_ENVIRONMENT_NAME_PAIRS)

const DYNAMIC_ENVIRONMENT_NAME_FAMILIES = [
  ['ORCH_PORTS_', 'BOTTEGA_PORTS_'],
  ['ORCH_DB_', 'BOTTEGA_ORCHESTRATOR_DB_'],
  ['ORCH_ALLOC_', 'BOTTEGA_ALLOC_'],
] as const

export type LegacyEnvironmentNamePair = (typeof LEGACY_ENVIRONMENT_NAME_PAIRS)[number]

type ProcessEnvironmentNameConflict = {
  legacyNames: string[]
  replacementName: string
}

export type ProcessEnvironmentNameMigration = {
  set: Record<string, string>
  unset: string[]
  conflicts: ProcessEnvironmentNameConflict[]
}

/** The sealed subset is deliberately selected from the authority table, never restated. */
export const LEGACY_ENVIRONMENT_SECRET_NAMES = LEGACY_ENVIRONMENT_NAME_PAIRS.filter(
  (
    pair,
  ): pair is Extract<
    LegacyEnvironmentNamePair,
    readonly ['ORCH_RECORD_URL' | 'ORCH_RECORD_MIGRATE_URL', string]
  > => pair[0] === 'ORCH_RECORD_URL' || pair[0] === 'ORCH_RECORD_MIGRATE_URL',
)

export function replacementEnvironmentName(name: string): string | null {
  const fixed = LEGACY_ENVIRONMENT_NAMES.get(name)
  if (fixed) return fixed
  for (const [oldPrefix, newPrefix] of DYNAMIC_ENVIRONMENT_NAME_FAMILIES) {
    if (name.startsWith(oldPrefix) && name.length > oldPrefix.length) {
      return `${newPrefix}${name.slice(oldPrefix.length)}`
    }
  }
  return null
}

/** Decides the atomic rename of legacy names in one running process. */
export function processEnvironmentNameMigration(
  environment: Readonly<Record<string, string | undefined>>,
): ProcessEnvironmentNameMigration {
  const set: Record<string, string> = {}
  const unset: string[] = []
  const conflicts: ProcessEnvironmentNameConflict[] = []
  const claims = new Map<string, { legacyName: string; value: string }>()
  for (const [legacyName, legacyValue] of Object.entries(environment)) {
    if (legacyValue === undefined) continue
    const replacementName = replacementEnvironmentName(legacyName)
    if (!replacementName) continue
    const replacementValue = environment[replacementName]
    if (replacementValue === undefined) {
      const claim = claims.get(replacementName)
      if (!claim) {
        claims.set(replacementName, { legacyName, value: legacyValue })
        set[replacementName] = legacyValue
        unset.push(legacyName)
      } else if (claim.value === legacyValue) {
        unset.push(legacyName)
      } else {
        delete set[replacementName]
        unset.splice(unset.indexOf(claim.legacyName), 1)
        conflicts.push({ legacyNames: [claim.legacyName, legacyName], replacementName })
      }
    } else if (replacementValue === legacyValue) {
      unset.push(legacyName)
    } else {
      conflicts.push({ legacyNames: [legacyName], replacementName })
    }
  }
  return { set, unset, conflicts }
}

export type LegacyEnvironmentNameMatch = {
  name: string
  replacement: string
  index: number
}

/** Finds every whole legacy environment token, including dynamic-family members. */
export function legacyEnvironmentNameMatches(text: string): LegacyEnvironmentNameMatch[] {
  const matches: LegacyEnvironmentNameMatch[] = []
  const token = /[A-Z][A-Z0-9_]*/g
  for (const found of text.matchAll(token)) {
    const name = found[0]
    const replacement = replacementEnvironmentName(name)
    if (replacement) matches.push({ name, replacement, index: found.index })
  }
  return matches
}

if (import.meta.main) {
  const [command, path] = process.argv.slice(2)
  if (command !== 'check-file' || !path) process.exit(2)
  const matches = legacyEnvironmentNameMatches(await Bun.file(path).text())
  if (matches.length) {
    console.error([...new Set(matches.map(({ name }) => name))].join(', '))
    process.exit(1)
  }
}
