// concern: settings-apply-commands
/** Knows env import, adoption, guarded render writes, and restore command semantics. */
import { mkdirSync, realpathSync } from 'node:fs'
import { dirname } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { gitToplevel } from '../../../shared/git.ts'
import { readMachinePermissions, readMachineValue } from '../../../shared/machine-config.ts'
import { refusal as codedRefusal } from '../../../shared/refusal.ts'
import { resolveOrchestratorDatabase } from '../../../shared/state-directory.ts'
import { readDoc } from '../doc/doc-authoritative-read.ts'
import { setDoc, signedInDocOwner } from '../doc/docs.ts'
import { projectAt, projectByName } from '../project/projects.ts'
import { RefusalError } from '../refusal-error.ts'
import { isOrchWorkerProcess } from '../run/run-process.ts'
import {
  isPlainObject,
  type OwnedSettings,
  ownedEnvironmentNames,
  PERMISSION_LISTS,
  parseStoredOwnedSettings,
  permissionLists,
  refuseSettingsBody,
  SETTINGS_SCOPE,
  SETTINGS_SLUG,
  serializeOwnedSettings,
} from './settings.ts'
import { trySettingsApplyLease } from './settings-apply-lock.ts'
import { assertNoUnknownStoredSettingsEdit } from './settings-edit-refusal.ts'
import {
  mergeSettingsEnv,
  readSettingsEnv,
  selectedSettingsEnvironment,
  settingsEnvironmentFromJson,
  userSettingsEnvPath,
} from './settings-env.ts'
import {
  environmentForSettingsApply,
  missingSettingsEnvironmentRefusal,
  unprotectedEnvironmentRefusal,
} from './settings-environment-selection.ts'
import {
  claudeHomeFromEnvironment,
  projectLocalSettingsPath,
  projectSettingsPath,
  readLocalPermissionLists,
  tryReadSettingsFile,
  userLocalSettingsPath,
  userSettingsPath,
} from './settings-files.ts'
import {
  managedContextOffRefusal,
  rowImportCommand,
  settingsTargetBothRefusal,
  settingsTargetRequiredRefusal,
} from './settings-flag-refusals.ts'
import { withMachineProductHooks } from './settings-machine-hooks.ts'
import { resolveMachineHookRuntime } from './settings-machine-runtime.ts'
import { assertCurrentMachineHomeWriteAuthority } from './settings-machine-write-authority.ts'
import { mergeMachinePermissionOverlay } from './settings-permission-overlay.ts'
import {
  displaySettingsValue,
  parseSettingsFile,
  renderOwnedSettingsFile,
} from './settings-render.ts'
import { planSettingsSshApprovals, readRecordedSshRules } from './settings-ssh-approvals.ts'
import {
  applySettingsWrite,
  planSettingsWrite,
  restoreSettingsBackup,
  writeNewSettingsFileAtomically,
} from './settings-write.ts'

type Flags = {
  has(name: string): boolean
  flag(name: string): string | undefined
  values?(name: string): string[]
}
type Presentation = {
  log(...values: unknown[]): void
  exitCode(code: number): void
  cwd(): string
}
type Target = { kind: 'user' } | { kind: 'project'; name: string }

function withProductHooksForTarget(
  target: Target,
  settings: OwnedSettings,
  options: OwnedSettings['options'],
): OwnedSettings {
  if (target.kind === 'project') return settings
  return withMachineProductHooks(
    settings,
    options,
    resolveOrchestratorDatabase(process.env),
    readMachineValue('machine.global_use') as 'on' | 'off',
    resolveMachineHookRuntime(),
  ).settings
}

export async function settingsEnvImportCommand(
  flags: Flags,
  presentation: Presentation,
  workerProcess = () => isOrchWorkerProcess(process.env, process.pid),
): Promise<void> {
  if (flags.has('project')) {
    throw new RefusalError(
      codedRefusal(
        'settings.env-import-project-tracked',
        'refusing settings env import: project settings are tracked in git',
        { kind: 'edit', text: 'use --user for secrets-file env import' },
      ),
    )
  }
  if (!flags.has('user'))
    throw new RefusalError(
      codedRefusal(
        'settings.env-import-user-required',
        'refusing settings env import: pass --user',
        { kind: 'edit', text: 'add --user to the command' },
      ),
    )
  if (workerProcess()) {
    throw new RefusalError(
      codedRefusal(
        'settings.env-import-from-worker',
        'refusing settings env import from an orchestrator worker run',
        {
          kind: 'edit',
          text: `an operator must run ${PLATFORM_SLUG} machine settings env import --user`,
        },
      ),
    )
  }
  const home = claudeHomeFromEnvironment(process.env)
  if (!flags.has('dry-run')) {
    assertCurrentMachineHomeWriteAuthority('machine settings env import --user', [home])
  }
  const owner = await signedInDocOwner()
  const row = await readDoc(SETTINGS_SCOPE, null, SETTINGS_SLUG, owner)
  if (!row)
    throw new RefusalError(
      codedRefusal(
        'settings.env-import-no-user-row',
        'refusing settings env import: no user settings row',
        {
          kind: 'edit',
          text: `create the user settings row with ${rowImportCommand({ kind: 'user' })}, then re-run the env import`,
        },
      ),
    )
  const settingsPath = userSettingsPath(home)
  const secretsPath = userSettingsEnvPath(home)
  const imported = settingsEnvironmentFromJson(settingsPath)
  const owned = parseStoredOwnedSettings(row.body)
  const plainNames = new Set(Object.keys(owned.env ?? {}))
  const skipped = Object.keys(imported)
    .filter((name) => plainNames.has(name))
    .sort()
  const selected = Object.fromEntries(
    Object.entries(imported).filter(([name]) => !plainNames.has(name)),
  )
  const nextOwned = { ...owned, envKeys: Object.keys(selected).sort() }
  const refusal = refuseSettingsBody(SETTINGS_SCOPE, serializeOwnedSettings(nextOwned))
  if (refusal) throw new Error(refusal)
  if (!flags.has('dry-run')) assertNoUnknownStoredSettingsEdit(row.body)
  const result = mergeSettingsEnv(secretsPath, selected, flags.has('dry-run'))
  presentation.log(
    `env keys: ${result.names.length}${result.names.length ? ` ${result.names.join(', ')}` : ''}`,
  )
  presentation.log(`new: ${result.added}; already present: ${result.present}`)
  presentation.log(
    `skipped plain env: ${skipped.length}${skipped.length ? ` ${skipped.join(', ')}` : ''}`,
  )
  if (flags.has('dry-run')) {
    presentation.log('dry-run: settings.env and the settings row were not changed')
    return
  }
  await writeOwned(
    targetAddress({ kind: 'user' }, owner),
    nextOwned,
    'imported env key names',
    row.revision!,
  )
  presentation.log(`imported ${result.names.length} env key names`)
}

export async function settingsAdoptCommand(
  flags: Flags,
  requestedRules: string[],
  presentation: Presentation,
): Promise<void> {
  const target = resolveTarget(flags)
  const owner = target.kind === 'user' ? await signedInDocOwner() : null
  const row = await settingsRow(target, owner)
  if (!row)
    throw new RefusalError(
      codedRefusal(
        'settings.adopt-no-row',
        `refusing settings adopt: no settings row for ${targetLabel(target)}`,
        {
          kind: 'edit',
          text: `create the settings row with ${rowImportCommand(target)}, then re-run the adopt`,
        },
      ),
    )
  assertNoUnknownStoredSettingsEdit(row.body)
  if (flags.has('all') === requestedRules.length > 0) {
    throw new RefusalError(
      codedRefusal(
        'settings.adopt-all-or-rules',
        'refusing settings adopt: pass either --all or one or more rules',
        { kind: 'edit', text: 'pass --all alone, or name one or more rules without --all' },
      ),
    )
  }
  const root = targetRoot(target, presentation.cwd())
  const localPath =
    target.kind === 'user'
      ? userLocalSettingsPath(claudeHomeFromEnvironment(process.env))
      : projectLocalSettingsPath(root)
  const local = readLocalPermissionLists(localPath)
  const { rules: recorded, detail } = readRecordedSshRules(process.env)
  if (detail) presentation.log(detail)
  const selected = new Set(
    flags.has('all') ? PERMISSION_LISTS.flatMap((name) => local[name]) : requestedRules,
  )
  if (!flags.has('all')) {
    const candidates = new Set(PERMISSION_LISTS.flatMap((name) => local[name]))
    const unknown = [...selected].filter((rule) => !candidates.has(rule))
    if (unknown.length)
      throw new RefusalError(
        codedRefusal(
          'settings.adopt-rule-not-local',
          `refusing settings adopt: rule is not in ${localPath}`,
          { kind: 'edit', text: `name only rules listed in ${localPath}, or pass --all` },
        ),
      )
  }
  const owned = parseStoredOwnedSettings(row.body)
  for (const rule of recorded) selected.delete(rule)
  const adopted = adoptPermissionRules(owned, local, selected)
  await writeOwned(
    targetAddress(target, owner),
    owned,
    'adopted local permission grants',
    row.revision!,
  )
  presentation.log(`adopted: ${adopted.length}`)
  for (const [index, item] of adopted.entries()) {
    presentation.log(
      `  ${item.list} ${displaySettingsValue(`permissions.${item.list}[${index}]`, item.rule)}`,
    )
  }
}

function adoptPermissionRules(
  owned: OwnedSettings,
  local: Record<(typeof PERMISSION_LISTS)[number], string[]>,
  selected: Set<string>,
): { list: (typeof PERMISSION_LISTS)[number]; rule: string }[] {
  const current = permissionLists(owned.permissions)
  const permissions = isPlainObject(owned.permissions) ? { ...owned.permissions } : {}
  const adopted: { list: (typeof PERMISSION_LISTS)[number]; rule: string }[] = []
  for (const name of PERMISSION_LISTS) {
    const next = [...current[name]]
    for (const rule of local[name]) {
      if (!selected.has(rule) || next.includes(rule)) continue
      next.push(rule)
      adopted.push({ list: name, rule })
    }
    if (Object.hasOwn(permissions, name) || next.length > 0) permissions[name] = next
  }
  owned.permissions = permissions
  return adopted
}

function assertSettingsRenderWriteAuthority(target: Target): void {
  if (target.kind !== 'user') return
  assertCurrentMachineHomeWriteAuthority('machine settings render --write --user', [
    claudeHomeFromEnvironment(process.env),
  ])
}

export async function settingsRenderWriteCommand(
  flags: Flags,
  presentation: Presentation,
  workerProcess = () => isOrchWorkerProcess(process.env, process.pid),
): Promise<void> {
  if (workerProcess()) {
    throw new RefusalError(
      codedRefusal(
        'settings.render-write-from-worker',
        'refusing settings render --write from an orchestrator worker run',
        {
          kind: 'edit',
          text: `an operator must run ${PLATFORM_SLUG} machine settings render --write`,
        },
      ),
    )
  }
  const target = resolveTarget(flags)
  assertSettingsRenderWriteAuthority(target)
  const owner = target.kind === 'user' ? await signedInDocOwner() : null
  const row = await settingsRow(target, owner)
  if (!row)
    throw new RefusalError(
      codedRefusal(
        'settings.render-no-row',
        `refusing settings render: no settings row for ${targetLabel(target)}`,
        {
          kind: 'edit',
          text: `create the settings row with ${rowImportCommand(target)}, then re-run the render`,
        },
      ),
    )
  const root = targetRoot(target, presentation.cwd())
  if (
    target.kind === 'project' &&
    realpathSync(root) === realpathSync(projectByName(target.name)!.path)
  ) {
    throw new RefusalError(
      codedRefusal(
        'settings.write-in-main-checkout',
        `refusing settings write in registered main checkout ${root}\ninvariant: project settings writes happen in a disposable worktree`,
        {
          kind: 'edit',
          text: 'run in a worktree, commit the settings change, and land it by pull request',
        },
      ),
    )
  }
  const lockRequired = target.kind === 'user' && flags.has('yes')
  const lease = lockRequired ? trySettingsApplyLease(process.env) : null
  if (lockRequired && !lease)
    throw new Error(
      `settings apply is running; retry ${PLATFORM_SLUG} machine settings render --write`,
    )
  try {
    renderAndWriteSettings({ target, root, body: row.body, flags, presentation })
  } finally {
    lease?.release()
  }
}

function renderAndWriteSettings(input: {
  target: Target
  root: string
  body: string
  flags: Flags
  presentation: Presentation
}) {
  const { target, root, body, flags, presentation } = input
  const path = target.kind === 'user' ? userSettingsPath(root) : projectSettingsPath(root)
  const existing = tryReadSettingsFile(path)
  const parsed = existing ?? parseSettingsFile('{}')
  const hosted = parseStoredOwnedSettings(body)
  const merged =
    target.kind === 'user'
      ? mergeMachinePermissionOverlay(hosted, readMachinePermissions()).settings
      : hosted
  const base = withProductHooksForTarget(target, merged, hosted.options)
  const ssh =
    target.kind === 'user'
      ? planSettingsSshApprovals(base, readRecordedSshRules(process.env), process.env)
      : undefined
  const owned = ssh?.settings ?? base
  const { environment, missingEnvironment } = selectRenderWriteEnvironment({
    target,
    root,
    path,
    fileEnvKeys: parsed.envKeys,
    owned,
    droppedEnv: flags.values?.('drop-env') ?? [],
    fileExists: existing !== null,
  })
  const rendered = renderOwnedSettingsFile(parsed.text, owned, environment)
  const plan = existing ? planSettingsWrite(path, rendered) : null
  for (const detail of ssh?.details ?? []) presentation.log(detail)
  logWritePlan(
    target,
    path,
    owned,
    parsed.envKeys,
    plan === null || plan.currentText !== plan.renderedText,
    presentation.log,
  )
  if (!flags.has('yes')) {
    presentation.log('refusing settings write without --yes; no file was changed')
    presentation.exitCode(1)
    return
  }
  applySshRenderWrite(ssh, () => applyRenderWritePlan(plan, path, rendered, presentation.log))
  if (missingEnvironment.length > 0) {
    presentation.log(
      missingSettingsEnvironmentRefusal(userSettingsEnvPath(root), missingEnvironment),
    )
    presentation.exitCode(1)
  }
}

function applySshRenderWrite(
  ssh: ReturnType<typeof planSettingsSshApprovals> | undefined,
  write: () => void,
) {
  if (ssh) ssh.apply(write)
  else write()
}

function selectRenderWriteEnvironment(input: {
  target: Target
  root: string
  path: string
  fileEnvKeys: string[]
  owned: OwnedSettings
  droppedEnv: string[]
  fileExists: boolean
}): { environment: Record<string, string> | undefined; missingEnvironment: string[] } {
  if (input.target.kind === 'project') {
    if (input.droppedEnv.length > 0) {
      throw new RefusalError(
        codedRefusal(
          'settings.render-drop-env-user-only',
          'refusing settings render: --drop-env is user-only',
          { kind: 'edit', text: 'drop --drop-env, or render the user settings with --user' },
        ),
      )
    }
    return { environment: undefined, missingEnvironment: [] }
  }
  const secrets = readSettingsEnv(userSettingsEnvPath(input.root))
  const names = new Set(ownedEnvironmentNames(input.owned))
  const removed = input.fileEnvKeys.filter((name) => !names.has(name))
  const unprotected = removed.filter(
    (name) => !secrets.has(name) && !input.droppedEnv.includes(name),
  )
  if (unprotected.length > 0) {
    throw unprotectedEnvironmentRefusal(input.path, unprotected, true)
  }
  const selection = selectedSettingsEnvironment(secrets, input.owned.envKeys ?? [])
  return {
    environment: environmentForSettingsApply(
      input.owned,
      selection.selected,
      selection.missing,
      input.fileExists,
    ),
    missingEnvironment: selection.missing,
  }
}

function applyRenderWritePlan(
  plan: ReturnType<typeof planSettingsWrite> | null,
  path: string,
  rendered: string,
  log: (...values: unknown[]) => void,
): void {
  if (plan === null) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeNewSettingsFileAtomically(path, rendered)
    log(`wrote ${path}`)
    return
  }
  const result = applySettingsWrite(plan, process.env)
  if (!result.written) {
    log(`unchanged ${path}; no backup written`)
    return
  }
  log(`backup: ${result.backup}`)
  log(`wrote ${path}`)
}

export function settingsRestoreCommand(
  flags: Flags,
  backup: string,
  presentation: Presentation,
  workerProcess = () => isOrchWorkerProcess(process.env, process.pid),
): void {
  if (workerProcess()) {
    throw new RefusalError(
      codedRefusal(
        'settings.restore-from-worker',
        'refusing settings restore from an orchestrator worker run',
        { kind: 'edit', text: `an operator must run ${PLATFORM_SLUG} machine settings restore` },
      ),
    )
  }
  if (!flags.has('user') || flags.has('project')) {
    throw new RefusalError(
      codedRefusal(
        'settings.restore-user-required',
        'refusing settings restore: pass --user <backup>',
        { kind: 'edit', text: 'pass --user and the backup path, and drop --project' },
      ),
    )
  }
  const home = claudeHomeFromEnvironment(process.env)
  assertCurrentMachineHomeWriteAuthority('machine settings restore --user', [home])
  const target = userSettingsPath(home)
  restoreSettingsBackup(target, backup, process.env, flags.has('force'))
  presentation.log(`restored ${target} from ${backup}`)
}

function resolveTarget(flags: Flags): Target {
  const user = flags.has('user')
  const project = flags.flag('project')
  if (user && project) throw settingsTargetBothRefusal()
  if (!user && !project) throw settingsTargetRequiredRefusal()
  return user ? { kind: 'user' } : { kind: 'project', name: project! }
}

function targetRoot(target: Target, cwd: string): string {
  if (target.kind === 'user') return claudeHomeFromEnvironment(process.env)
  const project = projectByName(target.name)
  if (!project) throw new Error(`unknown project "${target.name}"`)
  if (project.settings.managedContext !== true) {
    throw managedContextOffRefusal(target.name)
  }
  if (projectAt(cwd)?.name !== target.name) return project.path
  if (realpathSync(cwd) === realpathSync(project.path)) return project.path
  const root = gitToplevel(cwd)
  if (!root)
    throw new RefusalError(
      codedRefusal(
        'settings.worktree-root-unfound',
        `refusing settings: cannot find the worktree root from ${cwd}`,
        { kind: 'edit', text: 'run the command from inside a git worktree of the project' },
      ),
    )
  return root
}

function settingsRow(target: Target, owner: string | null) {
  const address = targetAddress(target, owner)
  return readDoc(SETTINGS_SCOPE, address.subject, SETTINGS_SLUG, address.owner)
}

function targetAddress(target: Target, owner: string | null) {
  return { subject: target.kind === 'project' ? target.name : null, owner }
}

async function writeOwned(
  address: { subject: string | null; owner: string | null },
  owned: OwnedSettings,
  reason: string,
  expectedRevision: string,
): Promise<void> {
  await setDoc({
    scope: SETTINGS_SCOPE,
    subject: address.subject,
    owner: address.owner,
    slug: SETTINGS_SLUG,
    title: SETTINGS_SLUG,
    body: serializeOwnedSettings(owned),
    delivery: 'demand',
    reason,
    expectedRevision,
  })
}

/** Migrate only names in the stored user settings body; values remain in settings.env. */
export async function migrateStoredSettingsEnvironmentNames(
  replacement: (name: string) => string | null,
): Promise<Array<{ oldName: string; newName: string }>> {
  const owner = await signedInDocOwner()
  const row = await readDoc(SETTINGS_SCOPE, null, SETTINGS_SLUG, owner)
  if (!row) return []
  assertNoUnknownStoredSettingsEdit(row.body)
  const owned = parseStoredOwnedSettings(row.body)
  const current = owned.envKeys ?? []
  const { names: migrated, changed } = settingsEnvironmentNamesDecision(current, replacement)
  if (!changed.length) return []
  owned.envKeys = migrated
  await writeOwned(
    targetAddress({ kind: 'user' }, owner),
    owned,
    'migrated legacy environment key names',
    row.revision!,
  )
  return current.flatMap((oldName) => {
    const newName = replacement(oldName)
    return newName && newName !== oldName ? [{ oldName, newName }] : []
  })
}

/** Reverse only the stored settings key renames recorded by setup's backup manifest. */
export async function restoreStoredSettingsEnvironmentNames(
  migrations: ReadonlyArray<{ oldName: string; newName: string }>,
): Promise<void> {
  if (!migrations.length) return
  const owner = await signedInDocOwner()
  const row = await readDoc(SETTINGS_SCOPE, null, SETTINGS_SLUG, owner)
  if (!row) {
    throw new RefusalError(
      codedRefusal(
        'settings.setup-restore-no-row',
        'refusing setup restore: stored user settings are absent',
        {
          kind: 'edit',
          text: `restore the settings document, then re-run ${PLATFORM_SLUG} machine setup restore`,
        },
      ),
    )
  }
  assertNoUnknownStoredSettingsEdit(row.body)
  const owned = parseStoredOwnedSettings(row.body)
  const current = owned.envKeys ?? []
  for (const { oldName, newName } of migrations) {
    if (current.includes(oldName)) {
      throw new RefusalError(
        codedRefusal(
          'settings.setup-restore-old-key-present',
          `refusing setup restore: stored settings already contain ${oldName}`,
          {
            kind: 'edit',
            text: `delete that stored env key, then re-run ${PLATFORM_SLUG} machine setup restore`,
          },
        ),
      )
    }
    if (!current.includes(newName)) {
      throw new RefusalError(
        codedRefusal(
          'settings.setup-restore-new-key-missing',
          `refusing setup restore: stored settings do not contain ${newName}`,
          {
            kind: 'edit',
            text: `restore that stored env key, then re-run ${PLATFORM_SLUG} machine setup restore`,
          },
        ),
      )
    }
  }
  const reverse = new Map(migrations.map(({ oldName, newName }) => [newName, oldName]))
  owned.envKeys = current.map((name) => reverse.get(name) ?? name).sort()
  await writeOwned(
    targetAddress({ kind: 'user' }, owner),
    owned,
    'restored legacy environment key names',
    row.revision!,
  )
}

function settingsEnvironmentNamesDecision(
  current: string[],
  replacement: (name: string) => string | null,
): {
  names: string[]
  changed: string[]
} {
  const replacements = current.map((name) => replacement(name) ?? name)
  for (const [index, name] of replacements.entries()) {
    const prior = replacements.indexOf(name)
    if (prior !== index && current[prior] !== current[index]) {
      throw new RefusalError(
        codedRefusal(
          'settings.env-migration-collision',
          `refusing settings environment migration: ${current[prior]} and ${current[index]} both map to ${name}`,
          {
            kind: 'edit',
            text: `delete one stored env key, then re-run ${PLATFORM_SLUG} machine setup apply`,
          },
        ),
      )
    }
  }
  return {
    names: [...new Set(replacements)].sort(),
    changed: current.filter((name, index) => name !== replacements[index]),
  }
}

export async function assertStoredSettingsEnvironmentMigration(
  replacement: (name: string) => string | null,
): Promise<void> {
  const owner = await signedInDocOwner()
  const row = await readDoc(SETTINGS_SCOPE, null, SETTINGS_SLUG, owner)
  if (!row) return
  settingsEnvironmentNamesDecision(parseStoredOwnedSettings(row.body).envKeys ?? [], replacement)
}

function logWritePlan(
  target: Target,
  path: string,
  owned: OwnedSettings,
  fileEnvKeys: string[],
  changed: boolean,
  log: (...values: unknown[]) => void,
): void {
  const lists = permissionLists(owned.permissions)
  log(`plan ${targetLabel(target)} ${path}`)
  for (const name of PERMISSION_LISTS) log(`permissions.${name}: ${lists[name].length}`)
  log(`hooks: ${hookCount(owned.hooks)}`)
  if (target.kind === 'user') {
    const names = ownedEnvironmentNames(owned)
    log(`env keys: ${names.length}${names.length ? ` ${names.join(', ')}` : ''}`)
    const removed = fileEnvKeys.filter((name) => !names.includes(name))
    if (removed.length) log(`env keys removed: ${removed.length} ${removed.join(', ')}`)
  }
  log(`changed: ${changed ? 'yes' : 'no'}`)
}

function hookCount(hooks: unknown): number {
  if (!isPlainObject(hooks)) return 0
  return Object.values(hooks).reduce<number>(
    (count, value) => count + (Array.isArray(value) ? value.length : 0),
    0,
  )
}

function targetLabel(target: Target): string {
  return target.kind === 'user' ? 'user' : target.name
}
