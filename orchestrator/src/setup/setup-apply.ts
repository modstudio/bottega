// concern: setup-apply
/** Applies planned project actions in order through the project register service boundary. */

import { lstat, mkdir, open, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { MachineLevel } from '../../../shared/machine-config.ts'
import type { AgentMutation } from '../agent/agent-registry.ts'
import type { BestEffortSshPublishOutcome } from '../ssh/ssh-publish.ts'
import { applyBrowserTools, removeBrowserTools } from './browser-tools.ts'
import { applyClaudeSignin, removeClaudeSignin } from './claude-signin.ts'
import type { PreparedStateFileMigration } from './setup-environment.ts'
import { applyGitHubSignIn, type SetupSecretStdinRunner } from './setup-gh-sign-in.ts'
import { installHarness, skippedHarnessInstall } from './setup-harness-install.ts'
import { applySetupInstallVerify } from './setup-install-verify-runtime.ts'
import { removableLegacyPathTarget } from './setup-legacy-path.ts'
import {
  commandFailureReason,
  mcpAddArgv,
  mcpRemoveArgv,
  readMcpRegistration,
  reconcileClaudeMcpRegistration,
  runSetupCommand,
  SETUP_COMMAND_TIMEOUT_MS,
  type SetupCommandRunner,
  sameMcpRegistration,
  screenedMcpField,
} from './setup-mcp.ts'
import { migrateMcpConfigText } from './setup-mcp-config.ts'
import { type SetupAction, setupActionLine, setupActionPrerequisiteKinds } from './setup-planner.ts'
import {
  legacyPathNotRemovableRefusal,
  legacyPathRetargetedRefusal,
  recipeExistsRefusal,
  recipeParentOutsideRepositoryRefusal,
  recipePathNotDirectoryRefusal,
  recipePathOutsideRepositoryRefusal,
  recipePathSymlinkRefusal,
} from './setup-refusals.ts'
import { applyMaintenanceSchedules } from './setup-schedule-runtime.ts'
import { applySshTunnels } from './ssh-tunnels.ts'
import { applySshWake } from './ssh-wake.ts'

type AddAction = Extract<SetupAction, { kind: 'add' }>
type SetAction = Extract<SetupAction, { kind: 'set' }>
type RegistrationAction = Extract<SetupAction, { kind: 'register-mcp' }>
type LegacySymlinkAction = Extract<SetupAction, { kind: 'remove-legacy-symlink' }>
type AgentContextUpdate = Extract<SetupAction, { kind: 'set-agent-contexts' }>['agents'][number]

export const SETUP_ACTION_STATUSES = [
  'applied',
  'unchanged',
  'follow-up',
  'refused',
  'not-attempted',
] as const

type SetupActionStatus = (typeof SETUP_ACTION_STATUSES)[number]
type SetupAppliedActionStatus = Extract<SetupActionStatus, 'applied' | 'unchanged' | 'follow-up'>

export type SetupActionResult = SetupAction & {
  status: SetupActionStatus
  message: string | null
  condition?: 'waiting-for-sign-in'
}

export type SetupProjectService = {
  add(input: {
    path: string
    name: string
    stack: string | null
    canon: boolean
    settings: AddAction['settings']
    selectedSpace?: string
  }): Promise<unknown>
  fillAbsent(input: { name: string; fill: SetAction['fill'] }): Promise<unknown>
  adoptClonedCheckout?(name: string, path: string): Promise<unknown>
  currentRecipePath?(name: string): string | null
}

export type SetupEnvironmentService = {
  recordSessionPresent(): boolean
  publishSshHost?(
    retryCommand: string,
    sessionPresent: boolean,
  ): Promise<BestEffortSshPublishOutcome>
  migrateEnvironment(prepared?: PreparedStateFileMigration | null): Promise<{
    status: SetupAppliedActionStatus
    message: string | null
    condition?: 'waiting-for-sign-in'
  }>
  setMachineLevel?(level: MachineLevel): void
  setGlobalUse?(value: 'on' | 'off'): void
  setKeystore?(value: 'file'): string
}

export type SetupAgentService = {
  add(name: string, mutation: AgentMutation): void
  setContextTokens?(
    name: AgentContextUpdate['name'],
    contextTokens: AgentContextUpdate['contextTokens'],
  ): void
  disable?(name: string, reason: string): void
  probe(name: string, projectPath: string): Promise<{ ok: boolean | null; refusal?: string | null }>
}

export function setupResultsRequireAttention(results: readonly SetupActionResult[]): boolean {
  return results.some(
    (result) =>
      result.status === 'refused' ||
      (result.status === 'follow-up' && result.condition !== 'waiting-for-sign-in'),
  )
}

type CreatedRecipe = { path: string; device: number; inode: number; contentHash: string }

const contentHash = (content: string | Uint8Array): string =>
  new Bun.CryptoHasher('sha256').update(content).digest('hex')

function rendered(argv: string[]): string {
  return argv.map((part) => JSON.stringify(part)).join(' ')
}

function isBeneath(root: string, path: string): boolean {
  const offset = relative(root, path)
  return offset === '' || (!offset.startsWith(`..${sep}`) && offset !== '..' && !isAbsolute(offset))
}

async function ensureRecipeParent(root: string, parent: string): Promise<void> {
  const offset = relative(root, parent)
  if (!isBeneath(root, parent)) {
    throw recipePathOutsideRepositoryRefusal(root)
  }
  let current = root
  for (const component of offset.split(sep).filter(Boolean)) {
    current = resolve(current, component)
    await ensureRecipeDirectory(current)
  }
}

async function ensureRecipeDirectory(path: string): Promise<void> {
  let state: Awaited<ReturnType<typeof lstat>>
  try {
    state = await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    try {
      await mkdir(path)
    } catch (mkdirError) {
      if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') throw mkdirError
    }
    state = await lstat(path)
  }
  if (state.isSymbolicLink()) {
    throw recipePathSymlinkRefusal(path)
  }
  if (!state.isDirectory()) {
    throw recipePathNotDirectoryRefusal(path)
  }
}

async function writeRecipe(action: AddAction | SetAction): Promise<CreatedRecipe | null> {
  if (!action.recipeFile) return null
  const root = await realpath(action.path)
  const path = resolve(root, action.recipeFile.path)
  if (!isBeneath(root, path)) {
    throw recipePathOutsideRepositoryRefusal(root)
  }
  const parent = dirname(path)
  await ensureRecipeParent(root, parent)
  const canonicalParent = await realpath(parent)
  if (!isBeneath(root, canonicalParent)) {
    throw recipeParentOutsideRepositoryRefusal(root)
  }
  try {
    const handle = await open(path, 'wx')
    try {
      await handle.writeFile(action.recipeFile.content, 'utf8')
      const state = await handle.stat()
      return {
        path,
        device: state.dev,
        inode: state.ino,
        contentHash: contentHash(action.recipeFile.content),
      }
    } finally {
      await handle.close()
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw recipeExistsRefusal(path)
    }
    throw error
  }
}

export function applyMcpRegistration(
  action: RegistrationAction,
  runner: SetupCommandRunner = runSetupCommand,
): 'applied' | 'unchanged' {
  if (action.harness === 'claude') {
    const result = reconcileClaudeMcpRegistration({
      port: { runner, bin: action.bin },
      server: action.server,
      scope: 'user',
      present: true,
      check: false,
      forceReplace: action.replace,
      refuseChangedBeforeAdd: !action.replace,
      ...(action.legacyName ? { removeName: action.legacyName } : {}),
    })
    return result.changed ? 'applied' : 'unchanged'
  }
  if (!action.replace && guardRegistrationAdd(action, runner)) return 'unchanged'
  if (action.legacyName) removeMcpRegistration(action, action.legacyName, runner)
  const addArgv = mcpAddArgv(action.harness, action.bin, action.server)
  runRegistrationCommand(action.harness, addArgv, runner)
  const readback = readMcpRegistration(action.harness, action.bin, action.server.name, runner)
  if (!sameMcpRegistration(readback, action.server))
    throw new Error(
      `${action.harness} did not verify ${rendered(addArgv)} after add: ${readbackMismatch(readback, action.server)}`,
    )
  return 'applied'
}

function guardRegistrationAdd(action: RegistrationAction, runner: SetupCommandRunner): boolean {
  const current = readMcpRegistration(action.harness, action.bin, action.server.name, runner)
  if (sameMcpRegistration(current, action.server)) return true
  if (current.status === 'absent') return false
  const detail =
    current.status === 'registered' ? mismatchReason(current, action.server) : current.detail
  throw new Error(
    `${action.harness} ${action.server.name} changed before add (${detail}); run ${PLATFORM_SLUG} machine setup apply to review and replace it`,
  )
}

function removeMcpRegistration(
  action: RegistrationAction,
  name: Parameters<typeof mcpRemoveArgv>[2],
  runner: SetupCommandRunner,
): void {
  const removeArgv = mcpRemoveArgv(action.harness, action.bin, name)
  runRegistrationCommand(action.harness, removeArgv, runner)
}

function runRegistrationCommand(
  harness: RegistrationAction['harness'],
  argv: string[],
  runner: SetupCommandRunner,
): void {
  const result = runner(argv, SETUP_COMMAND_TIMEOUT_MS)
  if (result.exitCode !== 0 || result.timedOut || result.error)
    throw new Error(`${harness} refused ${rendered(argv)}: ${commandFailureReason(result)}`)
}

function readbackMismatch(
  readback: ReturnType<typeof readMcpRegistration>,
  server: RegistrationAction['server'],
): string {
  if (readback.status === 'registered') return mismatchReason(readback, server)
  if (readback.status === 'unreadable') return readback.detail
  return 'registration absent after add'
}

function mismatchReason(
  found: { command: string; args: string[] },
  expected: { command: string; args: string[] },
): string {
  const fields: string[] = []
  if (found.command !== expected.command)
    fields.push(
      `command expected ${screenedMcpField(expected.command)} found ${screenedMcpField(found.command)}`,
    )
  if (JSON.stringify(found.args) !== JSON.stringify(expected.args))
    fields.push(
      `args expected ${screenedMcpField(expected.args)} found ${screenedMcpField(found.args)}`,
    )
  return `mismatched ${fields.join('; ')}`
}

export async function applySetupActions(
  actions: SetupAction[],
  service: SetupProjectService,
  environment: SetupEnvironmentService,
  runner: SetupCommandRunner = runSetupCommand,
  preparedStateFileMigration?: PreparedStateFileMigration | null,
  agents?: SetupAgentService,
  secretStdinRunner?: SetupSecretStdinRunner,
): Promise<SetupActionResult[]> {
  const results: SetupActionResult[] = []
  for (const action of actions) {
    const refusedPrerequisite = setupActionPrerequisiteKinds(action.kind)
      .map((kind) => results.find((result) => result.kind === kind && result.status === 'refused'))
      .find((result) => result !== undefined)
    if (refusedPrerequisite) {
      results.push({
        ...action,
        status: 'not-attempted',
        message: `not attempted: requires ${setupActionLine(refusedPrerequisite)}, which was refused`,
      })
      continue
    }
    try {
      const applied =
        action.kind === 'install-schedules'
          ? await applyScheduleAction()
          : await applySetupAction(
              action,
              service,
              environment,
              runner,
              preparedStateFileMigration,
              agents,
              secretStdinRunner,
            )
      results.push({ ...action, ...applied })
    } catch (error) {
      results.push({
        ...action,
        status: 'refused',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return results
}

async function applyScheduleAction(): Promise<{
  status: SetupAppliedActionStatus
  message: string | null
}> {
  const results = await applyMaintenanceSchedules()
  const applied = results.some((result) => result.status === 'applied')
  const skipped = results.filter((result) => result.status === 'skipped')
  return {
    status: applied ? 'applied' : 'unchanged',
    message: skipped.length
      ? skipped.map((result) => `${result.label} skipped — ${result.reason}`).join('; ')
      : null,
  }
}

function applyMachineSettingAction(
  action: SetupAction,
  environment: SetupEnvironmentService,
): { status: SetupAppliedActionStatus; message: string | null } | null {
  if (action.kind === 'set-machine-level') {
    if (!environment.setMachineLevel) throw new Error('machine-level writer is unavailable')
    environment.setMachineLevel(action.to)
    return { status: 'applied', message: null }
  }
  if (action.kind === 'set-global-use') {
    if (!environment.setGlobalUse) throw new Error('global-use writer is unavailable')
    environment.setGlobalUse(action.to)
    return { status: 'applied', message: null }
  }
  if (action.kind === 'set-keystore') {
    if (!environment.setKeystore) throw new Error('keystore writer is unavailable')
    return {
      status: 'applied',
      message: environment.setKeystore(action.to),
    }
  }
  return null
}

function applySignInOrCloneAction(
  action: SetupAction,
  service: SetupProjectService,
  runner: SetupCommandRunner,
  secretStdinRunner?: SetupSecretStdinRunner,
):
  | ReturnType<typeof applyGitHubSignIn>
  | ReturnType<typeof applyCloneProject>
  | ReturnType<typeof applyClaudeSignin>
  | ReturnType<typeof applyBrowserTools>
  | ReturnType<typeof applySshWake>
  | null {
  if (action.kind === 'install-claude-signin')
    return applyClaudeSignin(
      action.project,
      process.env,
      action.probeError,
      action.token,
      action.tokenResolved,
    )
  if (action.kind === 'remove-claude-signin') return removeClaudeSignin()
  if (action.kind === 'install-ssh-wake') return applySshWake(action.hosts)
  if (action.kind === 'remove-ssh-wake') return applySshWake([])
  if (action.kind === 'install-browser-tools')
    return applyBrowserTools(action.claudeBin, action.sandboxRestricted, runner)
  if (action.kind === 'remove-browser-tools') return removeBrowserTools(action.claudeBin, runner)
  if (action.kind === 'gh-sign-in') return applyGitHubSignIn(action, runner, secretStdinRunner)
  if (action.kind === 'clone-project') return applyCloneProject(action, service, runner)
  return null
}

function applyHarnessAction(
  action: SetupAction,
  runner: SetupCommandRunner,
): ReturnType<typeof installHarness> | null {
  if (action.kind === 'install-harness') return installHarness(action.harness, action.route, runner)
  if (action.kind === 'skip-harness-install') {
    return skippedHarnessInstall(action.harness, action.route)
  }
  return null
}

async function applySetupAction(
  action: SetupAction,
  service: SetupProjectService,
  environment: SetupEnvironmentService,
  runner: SetupCommandRunner,
  preparedStateFileMigration?: PreparedStateFileMigration | null,
  agents?: SetupAgentService,
  secretStdinRunner?: SetupSecretStdinRunner,
): Promise<{
  status: SetupAppliedActionStatus
  message: string | null
  condition?: 'waiting-for-sign-in'
}> {
  if (action.kind === 'migrate-environment') {
    return environment.migrateEnvironment(preparedStateFileMigration)
  }
  const signInOrClone = applySignInOrCloneAction(action, service, runner, secretStdinRunner)
  if (signInOrClone) return signInOrClone
  const harness = applyHarnessAction(action, runner)
  if (harness) return harness
  const direct = await applyDirectSetupAction(action, environment)
  if (direct) return direct
  const machineSetting = applyMachineSettingAction(action, environment)
  if (machineSetting) return machineSetting
  if (action.kind === 'migrate-mcp-config') {
    const current = await readFile(action.path, 'utf8')
    const migrated = migrateMcpConfigText(current, {
      renameServerKeys: basename(action.path) !== '.claude.json',
    })
    if (current === migrated) return { status: 'unchanged', message: null }
    await writeFile(action.path, migrated, 'utf8')
    return { status: 'applied', message: null }
  }
  if (action.kind === 'remove-legacy-symlink')
    return { status: await applyLegacyPathSymlinkRemoval(action), message: null }
  if (action.kind === 'register-mcp')
    return { status: applyMcpRegistration(action, runner), message: null }
  const agentAction = await applyAgentAction(action, agents)
  if (agentAction) return agentAction
  const projectAction = await applyProjectAction(action, service)
  if (projectAction) return projectAction
  return { status: 'unchanged', message: null }
}

async function applyDirectSetupAction(
  action: SetupAction,
  environment: SetupEnvironmentService,
): Promise<{ status: SetupAppliedActionStatus; message: string | null } | null> {
  if (action.kind === 'install-verify')
    return applySetupInstallVerify(environment.recordSessionPresent())
  if (action.kind === 'publish-ssh-host') return applySetupSshPublish(environment)
  if (action.kind === 'reconcile-ssh-tunnels') {
    const result = await applySshTunnels(action.tunnels, {
      registeredMachineNames: async () => action.names,
    })
    return { status: result.changed ? 'applied' : 'unchanged', message: result.message }
  }
  if (
    action.kind !== 'unchanged' &&
    action.kind !== 'mcp-unchanged' &&
    action.kind !== 'mcp-skipped'
  )
    return null
  return {
    status: 'unchanged',
    message: action.kind === 'mcp-skipped' ? (action.reason ?? null) : null,
  }
}

async function applySetupSshPublish(environment: SetupEnvironmentService): Promise<{
  status: SetupAppliedActionStatus
  message: string
  condition?: 'waiting-for-sign-in'
}> {
  const retryCommand = `${PLATFORM_SLUG} machine setup apply`
  const sessionPresent = environment.recordSessionPresent()
  const publish = await import('../ssh/ssh-publish.ts')
  const outcome = !sessionPresent
    ? await publish.bestEffortPublishCurrentMachineSshHost(retryCommand, {
        sessionPresent: false,
      })
    : environment.publishSshHost
      ? await environment.publishSshHost(retryCommand, true)
      : await publish.bestEffortPublishCurrentMachineSshHost(retryCommand)
  const refresh =
    sessionPresent && !environment.publishSshHost
      ? await (await import('../ssh/ssh-refresh.ts')).bestEffortRefreshSshFiles({
          sessionPresent: true,
        })
      : null
  const message = refresh ? `${outcome.message}\n${refresh}` : outcome.message
  if (outcome.status === 'published' || outcome.status === 'unchanged') {
    return {
      status: outcome.status === 'published' ? 'applied' : 'unchanged',
      message,
    }
  }
  return {
    status: 'follow-up',
    message,
    ...(outcome.status === 'waiting-for-sign-in' ? { condition: 'waiting-for-sign-in' } : {}),
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

const CLONE_PROGRESS_LINE =
  /^(Cloning into\b|remote: (Enumerating|Counting|Compressing|Total)\b|(Receiving|Unpacking) objects:|Resolving deltas:|Updating files:|Checking out files:)/

/** Keep git's error lines from a clone's output and drop its progress lines. */
function cloneErrorLines(output: string): string {
  return output
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter((line) => line && !CLONE_PROGRESS_LINE.test(line))
    .join('\n')
}

async function applyCloneProject(
  action: Extract<SetupAction, { kind: 'clone-project' }>,
  service: SetupProjectService,
  runner: SetupCommandRunner,
): Promise<{ status: SetupAppliedActionStatus; message: string | null }> {
  if (await pathExists(action.path)) {
    return {
      status: 'unchanged',
      message: `${action.path} already exists; the directory was left untouched; register it with: ${PLATFORM_SLUG} project add ${action.path} --name ${action.project.name}`,
    }
  }
  const result = runner(
    [action.bin, 'repo', 'clone', action.project.repository, action.path],
    SETUP_COMMAND_TIMEOUT_MS,
  )
  if (result.exitCode !== 0 || result.timedOut || result.error) {
    if (await pathExists(action.path)) await rm(action.path, { recursive: true, force: true })
    const ghMessage = cloneErrorLines(result.stderr) || cloneErrorLines(result.stdout)
    throw new Error(
      `gh repo clone ${action.project.repository} ${action.path} refused: ${ghMessage ? screenedMcpField(ghMessage) : commandFailureReason(result)}`,
    )
  }
  try {
    if (!service.adoptClonedCheckout) throw new Error('clone adoption service is unavailable')
    await service.adoptClonedCheckout(action.project.name, action.path)
  } catch (error) {
    if (await pathExists(action.path)) await rm(action.path, { recursive: true, force: true })
    throw error
  }
  return { status: 'applied', message: null }
}

async function applyProjectAction(
  action: SetupAction,
  service: SetupProjectService,
): Promise<{ status: SetupAppliedActionStatus; message: null } | null> {
  if (action.kind === 'add') {
    await applyAddAction(action, service)
    return { status: 'applied', message: null }
  }
  if (action.kind === 'set') {
    await applySetAction(action, service)
    return { status: 'applied', message: null }
  }
  return null
}

async function applyAgentAction(
  action: SetupAction,
  agents?: SetupAgentService,
): Promise<{ status: SetupAppliedActionStatus; message: string | null } | null> {
  if (action.kind === 'register-agents') return applyAgentRegistrations(action, agents)
  if (action.kind === 'set-agent-contexts') return applyAgentContextUpdates(action, agents)
  if (action.kind === 'disable-agents') return applyAgentDisablements(action, agents)
  if (action.kind === 'probe-agents') return applyAgentProbes(action, agents)
  return null
}

function applyAgentContextUpdates(
  action: Extract<SetupAction, { kind: 'set-agent-contexts' }>,
  agents?: SetupAgentService,
): { status: SetupAppliedActionStatus; message: string } {
  if (!agents?.setContextTokens) throw new Error('agent context-window adapter is unavailable')
  const lines: string[] = []
  let failed = false
  for (const declaration of action.agents) {
    try {
      agents.setContextTokens(declaration.name, declaration.contextTokens)
      lines.push(`${declaration.name}: context window set to ${declaration.contextTokens}`)
    } catch (error) {
      failed = true
      lines.push(
        `${declaration.name}: failed; fix: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  return { status: failed ? 'follow-up' : 'applied', message: lines.join('; ') }
}

function applyAgentDisablements(
  action: Extract<SetupAction, { kind: 'disable-agents' }>,
  agents?: SetupAgentService,
): { status: SetupAppliedActionStatus; message: string } {
  if (!agents?.disable) throw new Error('agent disable adapter is unavailable')
  const lines: string[] = []
  let failed = false
  for (const declaration of action.agents) {
    try {
      agents.disable(declaration.name, declaration.reason)
      lines.push(`${declaration.name}: disabled`)
    } catch (error) {
      failed = true
      lines.push(
        `${declaration.name}: failed; fix: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  return { status: failed ? 'follow-up' : 'applied', message: lines.join('; ') }
}

function applyAgentRegistrations(
  action: Extract<SetupAction, { kind: 'register-agents' }>,
  agents?: SetupAgentService,
): { status: SetupAppliedActionStatus; message: string } {
  if (!agents) throw new Error('agent registration adapter is unavailable')
  const lines: string[] = []
  let failed = false
  for (const declaration of action.agents) {
    try {
      agents.add(declaration.name, declaration.mutation)
      lines.push(`${declaration.name}: registered`)
    } catch (error) {
      failed = true
      lines.push(
        `${declaration.name}: failed; fix: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  return { status: failed ? 'follow-up' : 'applied', message: lines.join('; ') }
}

async function applyAgentProbes(
  action: Extract<SetupAction, { kind: 'probe-agents' }>,
  agents?: SetupAgentService,
): Promise<{ status: SetupAppliedActionStatus; message: string }> {
  if (!agents) throw new Error('agent probe adapter is unavailable')
  const lines: string[] = []
  for (const name of action.names) {
    try {
      const result = await agents.probe(name, action.projectPath)
      lines.push(
        result.ok
          ? `${name}: passed`
          : `${name}: failed${result.refusal ? ` (${result.refusal})` : ''}; fix: from ${action.projectPath}, run ${PLATFORM_SLUG} agent probe ${name}`,
      )
    } catch (error) {
      lines.push(
        `${name}: failed (${error instanceof Error ? error.message : String(error)}); fix: from ${action.projectPath}, run ${PLATFORM_SLUG} agent probe ${name}`,
      )
    }
  }
  return { status: 'applied', message: lines.join('; ') }
}

async function applyLegacyPathSymlinkRemoval(
  action: LegacySymlinkAction,
): Promise<'applied' | 'unchanged'> {
  try {
    await lstat(action.path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'unchanged'
    throw error
  }
  const target = removableLegacyPathTarget(action.path)
  if (target === null) {
    throw legacyPathNotRemovableRefusal(action.path)
  }
  if (target !== action.target) {
    throw legacyPathRetargetedRefusal(action.path, target)
  }
  await rm(action.path)
  return 'applied'
}

async function applyAddAction(action: AddAction, service: SetupProjectService): Promise<void> {
  const createdRecipe = await writeRecipe(action)
  try {
    await service.add({
      path: action.path,
      name: action.name,
      stack: action.stack,
      canon: true,
      settings: action.settings,
    })
  } catch (error) {
    await compensateRecipe(error, createdRecipe)
  }
}

async function applySetAction(action: SetAction, service: SetupProjectService): Promise<void> {
  const createdRecipe = await writeRecipe(action)
  try {
    await service.fillAbsent({ name: action.currentName, fill: action.fill })
  } catch (error) {
    const currentRecipePath = service.currentRecipePath?.(action.currentName)
    const requestedRecipePath = action.fill.settings.worktree?.recipePath
    if (requestedRecipePath && currentRecipePath === requestedRecipePath) {
      throw new Error(
        `hosted write failed after recipePath was committed locally; recipe file was kept: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    await compensateRecipe(error, createdRecipe)
  }
}

async function compensateRecipe(
  error: unknown,
  createdRecipe: CreatedRecipe | null,
): Promise<never> {
  if (!createdRecipe) throw error
  try {
    const state = await lstat(createdRecipe.path)
    const hash = state.isFile() ? contentHash(await readFile(createdRecipe.path)) : null
    const stillOurs =
      state.dev === createdRecipe.device &&
      state.ino === createdRecipe.inode &&
      hash === createdRecipe.contentHash
    if (!stillOurs) {
      throw new Error('file identity or content changed after creation; left it in place')
    }
    await rm(createdRecipe.path)
  } catch (cleanupError) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}; could not remove recipe created by this apply at ${createdRecipe.path}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
    )
  }
  throw error
}
