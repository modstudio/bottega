// concern: setup-planner
/** Resolves setup answers into ordered project-register actions. Pure: it never applies them. */

import type { Keystore } from '../../../shared/key-store-constants.ts'
import { MACHINE_LEVELS, type MachineLevel } from '../../../shared/machine-config.ts'
import {
  MAINTENANCE_SCHEDULE_DESCRIPTION,
  schedulePlatformSupported,
} from '../../../shared/schedule-policy.ts'
import type { ProjectSettings } from '../project/projects.ts'
import { decideBrowserToolsPlan } from './browser-tools.ts'
import type {
  DeclaredAgentContextUpdate,
  DeclaredAgentRegistration,
} from './setup-agent-declarations.ts'
import { probesWithProject } from './setup-agent-declarations.ts'
import {
  APPLY_SPACE_DISABLED_QUESTION_ID,
  MACHINE_GLOBAL_USE_QUESTION_ID,
  MACHINE_LEVEL_QUESTION_ID,
  PROBE_AGENTS_QUESTION_ID,
  REGISTER_AGENTS_QUESTION_ID,
  type SetupCloneCandidate,
  type SetupPlan,
  type SetupProposal,
  type SetupQuestion,
} from './setup-engine.ts'
import type {
  HarnessInstallRoute,
  HarnessName,
  LegacyMcpServerName,
  McpServer,
} from './setup-mcp.ts'
import type { McpConfigMigration } from './setup-mcp-config.ts'
import { scheduleGaps } from './setup-schedule-policy.ts'
import { INFERRED_RECIPE_PATH } from './setup-toolchain.ts'
import type { RegisteredMachineNames, TunnelDeclaration } from './ssh-tunnels-policy.ts'
import type { SshWakeHost } from './ssh-wake.ts'

export type SetupAnswers = Record<string, string>
type SettingsDiff = Record<string, { from: unknown; to: unknown }>
type SetupActionBase = {
  path: string
  settingsDiff: SettingsDiff
  recipeFile?: { path: string; content: string }
}
export type SetupAction =
  | {
      kind: 'set-machine-level'
      from: MachineLevel | null
      to: MachineLevel
    }
  | { kind: 'set-global-use'; from: 'on' | 'off' | null; to: 'on' | 'off' }
  | { kind: 'set-keystore'; from: Keystore; to: 'file' }
  | (SetupActionBase & {
      kind: 'add'
      name: string
      stack: string | null
      settings: ProjectSettings
    })
  | (SetupActionBase & {
      kind: 'set'
      currentName: string
      fill: { stack?: string; settings: ProjectSettings }
    })
  | (SetupActionBase & {
      kind: 'unchanged'
      name: string
    })
  | {
      kind: 'register-mcp'
      harness: HarnessName
      bin: string
      server: McpServer
      replace: boolean
      legacyName?: LegacyMcpServerName
    }
  | {
      kind: 'mcp-unchanged' | 'mcp-skipped'
      harness: HarnessName
      bin: string
      server: McpServer
      reason?: string
    }
  | ({ kind: 'migrate-mcp-config' } & McpConfigMigration)
  | {
      kind: 'remove-legacy-symlink'
      path: string
      target: string
    }
  | { kind: 'install-schedules' }
  | {
      kind: 'register-agents'
      agents: DeclaredAgentRegistration[]
      spaceSlug: string
    }
  | { kind: 'set-agent-contexts'; agents: DeclaredAgentContextUpdate[] }
  | { kind: 'disable-agents'; agents: Array<{ name: string; reason: string }> }
  | { kind: 'probe-agents'; names: string[]; projectPath: string }
  | {
      kind: 'install-harness' | 'skip-harness-install'
      harness: HarnessName
      route: HarnessInstallRoute
    }
  | { kind: 'migrate-environment' }
  | { kind: 'gh-sign-in'; bin: string }
  | {
      kind: 'install-claude-signin'
      project: string | null
      token: string | null
      tokenResolved: boolean | null
      probeError: string | null
    }
  | { kind: 'remove-claude-signin' }
  | { kind: 'install-ssh-wake'; hosts: SshWakeHost[] }
  | { kind: 'remove-ssh-wake' }
  | {
      kind: 'reconcile-ssh-tunnels'
      tunnels: TunnelDeclaration[]
      names: RegisteredMachineNames
    }
  | { kind: 'install-browser-tools'; claudeBin: string; sandboxRestricted: boolean }
  | { kind: 'remove-browser-tools'; claudeBin: string }
  | {
      kind: 'clone-project'
      bin: string
      project: SetupCloneCandidate & { repository: string }
      path: string
    }
  | { kind: 'install-verify' }
  | { kind: 'publish-ssh-host' }

/** Declare which planned action kinds require another action in the same plan to succeed. */
export function setupActionPrerequisiteKinds(
  kind: SetupAction['kind'],
): readonly SetupAction['kind'][] {
  if (kind === 'add' || kind === 'set') return ['migrate-environment']
  if (kind === 'install-verify') return ['migrate-environment']
  if (kind === 'publish-ssh-host') return ['install-verify']
  if (kind === 'gh-sign-in') return ['migrate-environment']
  if (
    kind === 'install-claude-signin' ||
    kind === 'remove-claude-signin' ||
    kind === 'install-ssh-wake' ||
    kind === 'remove-ssh-wake' ||
    kind === 'reconcile-ssh-tunnels' ||
    kind === 'install-browser-tools' ||
    kind === 'remove-browser-tools'
  )
    return ['migrate-environment']
  if (kind === 'clone-project') return ['gh-sign-in']
  if (kind === 'install-schedules') return ['set-machine-level']
  return []
}

export function setupActionChangesMachine(action: SetupAction): boolean {
  switch (action.kind) {
    case 'add':
    case 'set':
    case 'register-mcp':
    case 'migrate-mcp-config':
    case 'remove-legacy-symlink':
    case 'install-schedules':
    case 'install-harness':
    case 'migrate-environment':
    case 'gh-sign-in':
    case 'install-claude-signin':
    case 'remove-claude-signin':
    case 'install-ssh-wake':
    case 'remove-ssh-wake':
    case 'reconcile-ssh-tunnels':
    case 'install-browser-tools':
    case 'remove-browser-tools':
    case 'clone-project':
    case 'install-verify':
    case 'publish-ssh-host':
    case 'set-machine-level':
    case 'set-global-use':
    case 'set-keystore':
    case 'register-agents':
    case 'set-agent-contexts':
    case 'disable-agents':
    case 'probe-agents':
      return true
    case 'unchanged':
    case 'mcp-unchanged':
    case 'mcp-skipped':
    case 'skip-harness-install':
      return false
  }
}

export function setupActionLine(action: SetupAction): string {
  switch (action.kind) {
    case 'register-mcp':
      return `${action.replace ? 'Replace' : 'Register'} ${action.server.name} in ${action.harness}`
    case 'migrate-mcp-config':
      return `Migrate MCP names in ${action.path}`
    case 'remove-legacy-symlink':
      return `Remove leftover ${action.path} symlink`
    case 'migrate-environment':
      return 'Migrate operator environment names'
    case 'gh-sign-in':
      return 'Sign in gh to github.com'
    case 'install-claude-signin':
      return 'Install Claude sign-in wrapper'
    case 'remove-claude-signin':
      return 'Remove Claude sign-in wrapper'
    case 'install-ssh-wake':
      return 'Install SSH machine wake hook'
    case 'remove-ssh-wake':
      return 'Remove SSH machine wake hook'
    case 'reconcile-ssh-tunnels':
      return action.tunnels.length
        ? 'Reconcile declared SSH tunnels'
        : 'Remove declared SSH tunnels'
    case 'install-browser-tools':
      return 'Install Playwright browser tools for Claude Code'
    case 'remove-browser-tools':
      return 'Remove Playwright MCP registration (browser cache kept)'
    case 'clone-project':
      return `Clone project ${action.project.name} (${action.path})`
    case 'install-verify':
      return 'Render and verify harness settings and user canon'
    case 'publish-ssh-host':
      return 'Publish this machine signed SSH host entry'
    case 'install-schedules':
      return `Install ${MAINTENANCE_SCHEDULE_DESCRIPTION}`
    case 'install-harness':
      return `Install ${action.harness}`
    case 'skip-harness-install':
      return `Skip ${action.harness} install`
    case 'set-machine-level':
      return `Set machine install level to ${action.to}`
    case 'set-global-use':
      return `Set global use to ${action.to}`
    case 'set-keystore':
      return 'Set keystore to file'
    case 'register-agents':
      return `Register ${action.agents.length} declared agents`
    case 'set-agent-contexts':
      return `Set declared context windows on ${action.agents.length} agents`
    case 'disable-agents':
      return `Disable ${action.agents.length} agents from the space declaration`
    case 'probe-agents':
      return `Probe ${action.names.length} declared agents`
    case 'add':
      return `Add project ${action.name} (${action.path})`
    case 'set':
      return `Update project ${action.currentName} (${action.path})`
    case 'unchanged':
      return `Project ${action.name} (${action.path})`
    case 'mcp-unchanged':
    case 'mcp-skipped':
      return `${action.server.name} in ${action.harness}`
  }
}

export type ValidatedSetupAnswers = { answers: SetupAnswers; ignoredIds: string[] }

/** Keeps answers to asked questions; ids of questions setup no longer asks are returned, not refused. */
export function validateSetupAnswers(
  questions: SetupQuestion[],
  value: unknown,
): ValidatedSetupAnswers {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('answers must be a JSON object mapping question id to option id')
  }
  const answers = value as Record<string, unknown>
  const known = new Map(questions.map((question) => [question.id, question]))
  const ignoredIds = Object.keys(answers).filter((id) => !known.has(id))
  for (const question of questions) {
    if (!Object.hasOwn(answers, question.id)) {
      throw new Error(`missing answer for ${JSON.stringify(question.id)}`)
    }
    const answer = answers[question.id]
    if (typeof answer !== 'string' || !question.options.some((option) => option.id === answer)) {
      throw new Error(
        `invalid option for ${JSON.stringify(question.id)}: ${JSON.stringify(answer)}; expected one of ${question.options.map((option) => option.id).join(', ')}`,
      )
    }
  }
  const kept = Object.fromEntries(
    Object.entries(answers).filter(([id]) => known.has(id)),
  ) as SetupAnswers
  return { answers: kept, ignoredIds }
}

/** Marks the notice naming answers dropped because setup no longer asks their questions. */
export const IGNORED_ANSWERS_NOTICE_PREFIX = 'ignored answers for questions setup no longer asks: '

/** The one owner of the ignored-answers notice: decides it and appends it, non-blocking, to the plan's notices. */
export function noteIgnoredAnswers(
  notices: { message: string; fix: string | null; blocking: boolean }[],
  ignoredIds: string[],
): void {
  if (!ignoredIds.length) return
  notices.push({
    message: `${IGNORED_ANSWERS_NOTICE_PREFIX}${ignoredIds.join(', ')}`,
    fix: null,
    blocking: false,
  })
}

function resolvedSettings(
  proposal: SetupProposal,
  answers: SetupAnswers,
  questions: SetupQuestion[],
): ProjectSettings {
  const settings = { ...proposal.project.settings }
  if (proposal.prefixQuestionId) {
    const answer = answers[proposal.prefixQuestionId]
    if (!answer) throw new Error(`missing answer for ${JSON.stringify(proposal.prefixQuestionId)}`)
    settings.keyPrefixes = [answer]
  }
  if (proposal.trunkQuestionId) {
    const trunkQuestionId = proposal.trunkQuestionId
    const question = questions.find((candidate) => candidate.id === trunkQuestionId)
    const option = question?.options.find((candidate) => candidate.id === answers[trunkQuestionId])
    // The engine owns what a choice means; ids are only stable answer handles.
    const effect = option?.effect
    if (effect?.trunk === null) delete settings.trunk
    else if (effect) settings.trunk = effect.trunk
  }
  if (
    proposal.recipeQuestionId &&
    answers[proposal.recipeQuestionId] === proposal.recipeActivationAnswer
  ) {
    settings.worktree = { ...settings.worktree, recipePath: INFERRED_RECIPE_PATH }
  }
  return settings
}

function diffSettings(current: ProjectSettings | null, proposed: ProjectSettings): SettingsDiff {
  const diff: SettingsDiff = {}
  for (const [key, to] of Object.entries(proposed)) {
    const from = current?.[key as keyof ProjectSettings] ?? null
    if (JSON.stringify(from) !== JSON.stringify(to)) diff[key] = { from, to }
  }
  return diff
}

function selectedMachineLevel(plan: SetupPlan, answers: SetupAnswers): MachineLevel {
  const selected = (answers[MACHINE_LEVEL_QUESTION_ID] ??
    plan.facts?.machine?.machineLevel ??
    'full') as MachineLevel
  if (!MACHINE_LEVELS.includes(selected)) {
    throw new Error(`missing answer for ${JSON.stringify(MACHINE_LEVEL_QUESTION_ID)}`)
  }
  return selected
}

function plannedScheduleActions(plan: SetupPlan, selectedLevel: MachineLevel): SetupAction[] {
  const machine = plan.facts?.machine
  const platform = machine?.os?.platform
  const hasInstalledRetiredSchedule =
    platform === 'darwin' &&
    machine.installationKind === 'distribution' &&
    selectedLevel === 'full' &&
    (machine.installedRetiredScheduleLabels?.length ?? 0) > 0
  const hasDriftedSchedule =
    platform !== undefined &&
    schedulePlatformSupported(platform) &&
    machine.installationKind === 'distribution' &&
    selectedLevel === 'full' &&
    scheduleGaps(machine.schedules ?? []).length > 0
  return hasInstalledRetiredSchedule || hasDriftedSchedule ? [{ kind: 'install-schedules' }] : []
}

export function plannedKeystoreAction(machine: SetupPlan['facts']['machine']): SetupAction | null {
  const keystore = machine.keystore
  return keystore?.keychainUsable === false && keystore.source.kind === 'default'
    ? { kind: 'set-keystore', from: keystore.value, to: 'file' }
    : null
}

function plannedRegistrations(
  plan: SetupPlan,
  answers: SetupAnswers,
  selectedLevel: MachineLevel,
): SetupAction[] {
  return plan.registrations.map((proposal) => {
    if (selectedLevel === 'record' && proposal.workerOnly) {
      return { ...proposal, kind: 'mcp-skipped', reason: 'not needed at install level record' }
    }
    if (proposal.state === 'same') return { ...proposal, kind: 'mcp-unchanged' }
    const answer = proposal.questionId ? answers[proposal.questionId] : undefined
    const apply = proposal.state === 'absent' ? answer === 'register' : answer === 'replace'
    if (!apply) return { ...proposal, kind: 'mcp-skipped' }
    return { ...proposal, kind: 'register-mcp', replace: proposal.state !== 'absent' }
  })
}

function plannedHarnessInstalls(plan: SetupPlan, answers: SetupAnswers): SetupAction[] {
  return (plan.harnessInstalls ?? []).map(({ harness, questionId, route }) => ({
    kind: answers[questionId] === 'install' ? 'install-harness' : 'skip-harness-install',
    harness,
    route,
  }))
}

function plannedAgentActions(plan: SetupPlan, answers: SetupAnswers): SetupAction[] {
  const declarationPlan = plan.agentDeclarations
  const registrations =
    declarationPlan && answers[REGISTER_AGENTS_QUESTION_ID] === 'register'
      ? declarationPlan.registrations
      : []
  const probeNames = declarationPlan
    ? probesWithProject({
        existingProbeNames: declarationPlan.existingProbeNames,
        registrations,
        projectPath: declarationPlan.projectPath,
      })
    : []
  return [
    ...(declarationPlan &&
    answers[APPLY_SPACE_DISABLED_QUESTION_ID] === 'apply' &&
    (declarationPlan.disablements?.length ?? 0)
      ? [{ kind: 'disable-agents' as const, agents: declarationPlan.disablements! }]
      : []),
    ...(registrations.length && declarationPlan
      ? [
          {
            kind: 'register-agents' as const,
            agents: registrations,
            spaceSlug: declarationPlan.spaceSlug,
          },
        ]
      : []),
    ...(declarationPlan?.contextUpdates?.length
      ? [{ kind: 'set-agent-contexts' as const, agents: declarationPlan.contextUpdates }]
      : []),
    ...(declarationPlan?.projectPath &&
    answers[PROBE_AGENTS_QUESTION_ID] === 'probe' &&
    probeNames.length
      ? [
          {
            kind: 'probe-agents' as const,
            names: probeNames,
            projectPath: declarationPlan.projectPath,
          },
        ]
      : []),
  ]
}

function plannedProjects(plan: SetupPlan, answers: SetupAnswers): SetupAction[] {
  return plan.proposals.map((proposal) => {
    const settings = resolvedSettings(proposal, answers, plan.questions)
    const settingsDiff = diffSettings(proposal.current?.settings ?? null, settings)
    const metadataDiffers = Boolean(
      proposal.current && proposal.current.stack === null && proposal.project.stack !== null,
    )
    const recipeFile =
      proposal.recipeQuestionId &&
      answers[proposal.recipeQuestionId] === 'write' &&
      proposal.recipeContent
        ? { path: INFERRED_RECIPE_PATH, content: proposal.recipeContent }
        : undefined
    if (!proposal.current) {
      return {
        kind: 'add',
        name: proposal.project.name,
        path: proposal.project.path,
        stack: proposal.project.stack,
        settings,
        settingsDiff,
        ...(recipeFile ? { recipeFile } : {}),
      }
    }
    if (metadataDiffers || Object.keys(settingsDiff).length) {
      const fillSettings = Object.fromEntries(
        Object.entries(settingsDiff).map(([key, change]) => [
          key,
          key === 'worktree' &&
          (recipeFile ||
            (change.to as ProjectSettings['worktree'] | undefined)?.recipePath ===
              INFERRED_RECIPE_PATH) &&
          !proposal.current?.settings.worktree?.recipePath
            ? { recipePath: INFERRED_RECIPE_PATH }
            : change.to,
        ]),
      ) as ProjectSettings
      return {
        kind: 'set',
        currentName: proposal.current.name,
        path: proposal.project.path,
        fill: {
          ...(metadataDiffers && proposal.project.stack ? { stack: proposal.project.stack } : {}),
          settings: fillSettings,
        },
        settingsDiff,
        ...(recipeFile ? { recipeFile } : {}),
      }
    }
    return {
      kind: 'unchanged',
      name: proposal.project.name,
      path: proposal.project.path,
      settingsDiff,
    }
  })
}

function plannedBrowserToolsAction(plan: SetupPlan): SetupAction | null {
  if (!plan.browserTools) return null
  const decision = decideBrowserToolsPlan(plan.browserTools)
  if (decision?.kind === 'install') {
    return {
      kind: 'install-browser-tools',
      claudeBin: decision.claudeBin,
      sandboxRestricted: decision.sandboxRestricted,
    }
  }
  return decision?.kind === 'remove'
    ? { kind: 'remove-browser-tools', claudeBin: decision.claudeBin }
    : null
}

function plannedSshWakeAction(plan: SetupPlan): SetupAction | null {
  if (plan.sshWake?.hosts.length) return { kind: 'install-ssh-wake', hosts: plan.sshWake.hosts }
  return plan.sshWake?.residue ? { kind: 'remove-ssh-wake' } : null
}

function plannedSshTunnelAction(plan: SetupPlan): SetupAction | null {
  if (!plan.sshTunnels) return null
  return plan.sshTunnels.tunnels.length || plan.sshTunnels.residue
    ? {
        kind: 'reconcile-ssh-tunnels',
        tunnels: plan.sshTunnels.tunnels,
        names: plan.sshTunnels.names,
      }
    : null
}

export function planSetupActions(plan: SetupPlan, answers: SetupAnswers): SetupAction[] {
  const selectedLevel = selectedMachineLevel(plan, answers)
  const currentLevel = plan.facts?.machine?.machineLevel
  const machineLevel: SetupAction | null =
    currentLevel === undefined || currentLevel === selectedLevel
      ? null
      : { kind: 'set-machine-level', from: currentLevel, to: selectedLevel }
  const selectedGlobalUse = answers[MACHINE_GLOBAL_USE_QUESTION_ID] as 'on' | 'off' | undefined
  const currentGlobalUse = plan.facts.machine.globalUse
  const globalUse: SetupAction | null =
    selectedGlobalUse === undefined || currentGlobalUse === selectedGlobalUse
      ? null
      : { kind: 'set-global-use', from: currentGlobalUse, to: selectedGlobalUse }
  const keystore = plannedKeystoreAction(plan.facts.machine)
  const gh = plan.facts.machine.gh
  const ghSignIn: SetupAction | null =
    gh?.path && !gh.loggedIn && plan.githubTokenProbe?.state === 'resolved'
      ? { kind: 'gh-sign-in', bin: gh.path }
      : null
  const claudeSignin: SetupAction | null = plan.claudeSignin?.enabled
    ? {
        kind: 'install-claude-signin',
        project: plan.claudeSignin.project,
        token: plan.claudeSignin.token,
        tokenResolved: plan.claudeSignin.tokenResolved,
        probeError: plan.claudeSignin.probeError,
      }
    : plan.claudeSignin?.residue
      ? { kind: 'remove-claude-signin' }
      : null
  const sshWake = plannedSshWakeAction(plan)
  const sshTunnels = plannedSshTunnelAction(plan)
  const browserToolsAction = plannedBrowserToolsAction(plan)
  const clones: SetupAction[] = (plan.cloneProjects ?? []).map(({ project, path }) => ({
    kind: 'clone-project',
    bin: gh.path!,
    project,
    path,
  }))
  const registrations = plannedRegistrations(plan, answers, selectedLevel)
  const migrations: SetupAction[] = (plan.mcpConfigMigrations ?? []).map((migration) => ({
    kind: 'migrate-mcp-config',
    ...migration,
  }))
  const legacySymlinks: SetupAction[] = (plan.legacyPathSymlinks ?? []).map((link) => ({
    kind: 'remove-legacy-symlink',
    path: link.path,
    target: link.target,
  }))
  return [
    ...(keystore ? [keystore] : []),
    { kind: 'migrate-environment' },
    ...(ghSignIn ? [ghSignIn] : []),
    ...(claudeSignin ? [claudeSignin] : []),
    ...(sshWake ? [sshWake] : []),
    ...(sshTunnels ? [sshTunnels] : []),
    ...(browserToolsAction ? [browserToolsAction] : []),
    ...clones,
    ...(globalUse ? [globalUse] : []),
    ...(machineLevel ? [machineLevel] : []),
    ...plannedHarnessInstalls(plan, answers),
    { kind: 'install-verify' },
    ...plannedScheduleActions(plan, selectedLevel),
    ...registrations,
    ...migrations,
    ...legacySymlinks,
    ...plannedProjects(plan, answers),
    ...plannedAgentActions(plan, answers),
    { kind: 'publish-ssh-host' },
  ]
}

export function recommendedAnswers(plan: SetupPlan): SetupAnswers {
  return Object.fromEntries(
    plan.questions.map((question) => [question.id, question.recommendation]),
  )
}
