// concern: setup-engine
/** Turns setup facts into proposals and ruling-shaped questions. Pure: no store, process, or filesystem. */

import { PLATFORM_NAME, PLATFORM_SLUG, WORKER_MCP_SERVER_NAME } from '../../../shared/brand.ts'
import type { MachineLevel } from '../../../shared/machine-config.ts'
import {
  MAINTENANCE_SCHEDULE_DESCRIPTION,
  RECORD_TUNNEL_SCHEDULE_LABEL,
  schedulePlatformSupported,
} from '../../../shared/schedule-policy.ts'
import type { Project, ProjectSettings } from '../project/projects.ts'
import type { BrowserToolsPlanFact } from './browser-tools.ts'
import type { ClaudeSigninPlanFact } from './claude-signin.ts'
import { developerNodeNotice } from './developer-node.ts'
import { dockerPrerequisiteNotices } from './docker-prerequisites.ts'
import {
  harnessInstallPrerequisiteNotice,
  missingHarnessInstallPrerequisites,
  neededHarnesses,
} from './harness-install-prerequisites.ts'
import {
  providerCredentialTrustNotices,
  type SetupCredentialTrustFact,
} from './provider-credential-trust-notice.ts'
import type { RepositoryFacts } from './repository-facts-types.ts'
import type {
  DeclaredAgentContextUpdate,
  DeclaredAgentRegistration,
} from './setup-agent-declarations.ts'
import type { SetupFacts } from './setup-facts.ts'
import type { GitHubTokenProbe } from './setup-gh-sign-in.ts'
import { githubTokenSetRemedy } from './setup-github-token.ts'
import type { LegacyPathSymlink } from './setup-legacy-path.ts'
import {
  HARNESS_MCP_CATALOGUE,
  type HarnessInstallRoute,
  type HarnessName,
  harnessCatalogueName,
  harnessDocumentation,
  harnessInstallRoute,
  harnessMcpServers,
  type LegacyMcpServerName,
  legacyMcpServerName,
  type McpReadback,
  type McpServer,
  manualMcpInstructions,
  sameMcpRegistration,
} from './setup-mcp.ts'
import type { McpConfigMigration } from './setup-mcp-config.ts'
import type { SetupNotice } from './setup-notice-types.ts'
import { INFERRED_RECIPE_PATH, inferredRecipeContent, proposedGate } from './setup-toolchain.ts'
import type { SshWakePlanFact } from './ssh-wake.ts'
import { wslSystemdRemedy } from './wsl-systemd-remedy.ts'

export type { SetupNotice } from './setup-notice-types.ts'

export type SetupQuestion = {
  id: string
  folderPath?: string
  question: string
  options: {
    id: string
    label: string
    why: string
    effect?: { trunk: string | null }
  }[]
  recommendation: string
  why: string
}

export type SetupCloneCandidate = {
  name: string
  repository: string | null
  path: string
  spaceName: string
  existingTarget: boolean
  alreadyLocal: boolean
  missingCheckoutMessage: string
}
export type SetupAgent = {
  name: string
  harness: string
  enabled: number | boolean
  probePassed: number | boolean
  provider?: string | null
}
export type SetupLifecycleResolver = (
  worktree: ProjectSettings['worktree'] | null | undefined,
  defaultConfigExists: boolean,
) => {
  form: 'command-templates' | 'inline-recipe' | 'tracked-recipe' | 'none'
}
export type SetupProposal = {
  repository: RepositoryFacts
  current: Project | null
  project: {
    name: string
    path: string
    stack: string | null
    settings: ProjectSettings
  }
  prefixQuestionId: string | null
  trunkQuestionId: string | null
  recipeQuestionId: string | null
  recipeActivationAnswer: 'write' | 'activate' | null
  recipeContent: string | null
}
type SetupRegistrationProposal = {
  harness: keyof SetupFacts['harnesses']
  bin: string
  server: McpServer
  current: McpReadback
  questionId: string | null
  state: 'absent' | 'same' | 'stale' | 'different' | 'unreadable'
  legacyName?: LegacyMcpServerName
  workerOnly: boolean
}
type SetupHarnessInstallProposal = {
  harness: HarnessName
  questionId: string
  route: HarnessInstallRoute
}

export type SetupPlan = {
  facts: { machine: SetupFacts; repositories: RepositoryFacts[] }
  proposals: SetupProposal[]
  registrations: SetupRegistrationProposal[]
  harnessInstalls?: SetupHarnessInstallProposal[]
  questions: SetupQuestion[]
  notices: SetupNotice[]
  githubTokenProbe?: GitHubTokenProbe
  browserTools?: BrowserToolsPlanFact
  claudeSignin?: ClaudeSigninPlanFact
  sshWake?: SshWakePlanFact
  cloneProjects?: Array<{ project: SetupCloneCandidate & { repository: string }; path: string }>
  folderSelection: { options: Array<{ path: string; name: string }>; defaults: string[] }
  mcpConfigMigrations?: McpConfigMigration[]
  legacyPathSymlinks?: LegacyPathSymlink[]
  agentDeclarations?: {
    registrations: DeclaredAgentRegistration[]
    contextUpdates?: DeclaredAgentContextUpdate[]
    disablements: Array<{ name: string; reason: string }>
    existingProbeNames: string[]
    projectPath: string | null
    spaceSlug: string
  }
}

export function recommendedMachineLevel(machine: SetupFacts): MachineLevel {
  if (machine.machineLevel) return machine.machineLevel
  return Object.values(machine.harnesses ?? {}).some((harness) => harness.auth === 'signed-in')
    ? 'full'
    : 'record'
}

export const MACHINE_LEVEL_QUESTION_ID = 'machine:level'
export const MACHINE_GLOBAL_USE_QUESTION_ID = 'machine:global-use'
export const REGISTER_AGENTS_QUESTION_ID = 'register-agents'
export const APPLY_SPACE_DISABLED_QUESTION_ID = 'apply-space-disabled'
export const PROBE_AGENTS_QUESTION_ID = 'probe-agents'

function machineLevelQuestion(machine: SetupFacts): SetupQuestion {
  return {
    id: MACHINE_LEVEL_QUESTION_ID,
    question: 'Which install level should this machine use?',
    options: [
      {
        id: 'record',
        label: 'Record',
        why: 'Provides tasks, documents, canon, the board, and workflow steps without worker jobs; it needs no worker agent command-line tool.',
      },
      {
        id: 'full',
        label: 'Full',
        why: 'Adds external worker agents; it needs a signed-in worker agent command-line tool, plus ripgrep, bubblewrap, and socat on Linux.',
      },
    ],
    recommendation: recommendedMachineLevel(machine),
    why: 'The install level controls whether this machine can dispatch external worker agents.',
  }
}

function globalUseQuestion(machine: SetupFacts): SetupQuestion {
  return {
    id: MACHINE_GLOBAL_USE_QUESTION_ID,
    question: `Should ${PLATFORM_NAME} act in every folder, or only in registered projects?`,
    options: [
      { id: 'on', label: 'Every folder', why: `Allows ${PLATFORM_NAME} to act globally.` },
      {
        id: 'off',
        label: 'Registered projects only',
        why: 'Limits actions to registered projects.',
      },
    ],
    recommendation: machine.globalUse ?? 'on',
    why: 'The declared default is every folder.',
  }
}

const questionId = (path: string, field: string) => `project:${encodeURIComponent(path)}:${field}`
const registrationQuestionId = (harness: string, server?: string) =>
  `harness:${harness}:mcp-${server ? `replace-${server}` : 'register'}`
const harnessInstallQuestionId = (harness: HarnessName) => `harness:${harness}:install`

type HarnessFacts = SetupFacts['harnesses'][keyof SetupFacts['harnesses']]

function registrationState(current: McpReadback): SetupRegistrationProposal['state'] {
  if (current.status === 'registered' || current.status === 'different') return 'different'
  if (current.status === 'stale') return 'stale'
  return 'unreadable'
}

function registrationToMigrate(
  facts: NonNullable<HarnessFacts['mcp']>,
  server: McpServer,
): { current: McpReadback; legacyName: LegacyMcpServerName | null } {
  const legacyName = legacyMcpServerName(server.name)
  const legacy = facts.legacyRegistrations?.[legacyName]
  if (legacy && legacy.status !== 'absent') return { current: legacy, legacyName }
  return {
    current: facts.registrations[server.name] ?? {
      status: 'unreadable',
      detail: 'registration was not captured',
    },
    legacyName: null,
  }
}

function replacementQuestion(
  harness: keyof SetupFacts['harnesses'],
  server: McpServer,
  current: McpReadback,
  legacyName: LegacyMcpServerName | null,
): SetupQuestion {
  const id = registrationQuestionId(harness, server.name)
  if (legacyName) {
    return {
      id,
      question: `Rename the legacy ${legacyName} MCP registration to ${server.name} in ${harness}?`,
      options: [
        {
          id: 'keep',
          label: 'Keep legacy',
          why: `Preserves ${harness}'s legacy ${legacyName} registration.`,
        },
        {
          id: 'replace',
          label: 'Rename',
          why: `Removes ${legacyName} and registers ${server.name} with ${PLATFORM_NAME}'s current command and arguments.`,
        },
      ],
      recommendation: 'replace',
      why: `${legacyName} is the legacy name for ${server.name}.`,
    }
  }
  return {
    id,
    question: `Replace the existing ${server.name} MCP registration in ${harness}?`,
    options: [
      {
        id: 'keep',
        label: 'Keep existing',
        why: `Preserves ${harness}'s current ${server.name} registration.`,
      },
      {
        id: 'replace',
        label: 'Replace',
        why: `Updates ${server.name} to ${PLATFORM_NAME}'s current command and arguments.`,
      },
    ],
    recommendation: current.status === 'stale' ? 'replace' : 'keep',
    why:
      current.status === 'stale'
        ? `The existing registration is stale: ${current.detail}.`
        : current.status === 'different' || current.status === 'registered'
          ? `The registered command or arguments differ from ${PLATFORM_NAME}.`
          : current.status === 'unreadable'
            ? `The existing registration could not be read exactly: ${current.detail}`
            : 'The existing registration was not found.',
  }
}

function proposeHarnessRegistrations(
  harness: keyof SetupFacts['harnesses'],
  facts: HarnessFacts,
  servers: McpServer[],
  questions: SetupQuestion[],
  notices: SetupNotice[],
): SetupRegistrationProposal[] {
  if (!facts.path || !facts.mcpPath || !facts.mcp) return []
  const mcpBin = facts.mcpPath
  if (facts.mcp.support === 'manual') {
    notices.push({
      message: `${harness} cannot register a local MCP server non-interactively through its CLI`,
      fix: manualMcpInstructions(harness),
      blocking: false,
    })
    return []
  }
  const desired = servers.filter((server) => harnessMcpServers(harness).includes(server.name))
  const absent = desired.filter((server) => {
    if (facts.mcp?.registrations[server.name]?.status !== 'absent') return false
    const legacy = facts.mcp.legacyRegistrations?.[legacyMcpServerName(server.name)]
    return !legacy || legacy.status === 'absent'
  })
  const absentQuestionId = absent.length ? registrationQuestionId(harness) : null
  if (absentQuestionId) {
    const recommendation = facts.auth === 'signed-out' ? 'skip' : 'register'
    questions.push({
      id: absentQuestionId,
      question: `Register ${absent.map((server) => server.name).join(' and ')} in ${harness} at user scope?`,
      options: [
        {
          id: 'register',
          label: 'Register',
          why: `Makes ${PLATFORM_NAME}'s selected MCP servers available in ${harness}.`,
        },
        {
          id: 'skip',
          label: 'Skip',
          why: `Leaves ${harness}'s user MCP configuration unchanged.`,
        },
      ],
      recommendation,
      why:
        facts.auth === 'signed-out'
          ? `${harness} is installed but signed out.`
          : `${harness} is installed and does not have the selected servers.`,
    })
  }
  return desired.map((server) => {
    const workerOnly = server.name === WORKER_MCP_SERVER_NAME
    const { current, legacyName } = registrationToMigrate(facts.mcp!, server)
    const migrating = legacyName !== null
    if (!migrating && sameMcpRegistration(current, server)) {
      return {
        harness,
        bin: mcpBin,
        server,
        current,
        questionId: null,
        state: 'same',
        workerOnly,
      }
    }
    if (current.status === 'absent') {
      return {
        harness,
        bin: mcpBin,
        server,
        current,
        questionId: absentQuestionId,
        state: 'absent',
        workerOnly,
      }
    }
    const replaceQuestionId = registrationQuestionId(harness, server.name)
    questions.push(replacementQuestion(harness, server, current, legacyName))
    if (current.status === 'unreadable')
      notices.push({
        message: `${harness} ${server.name} registration could not be read exactly: ${current.detail}`,
        fix: `${facts.path} ${harness === 'grok' ? 'mcp list --json' : `mcp get ${server.name}`}`,
        blocking: false,
      })
    return {
      harness,
      bin: mcpBin,
      server,
      current,
      questionId: replaceQuestionId,
      state: registrationState(current),
      ...(migrating ? { legacyName } : {}),
      workerOnly,
    }
  })
}

function proposeMcpRegistrations(
  machine: SetupFacts,
  agents: SetupAgent[],
  servers: McpServer[],
  questions: SetupQuestion[],
  notices: SetupNotice[],
): SetupRegistrationProposal[] {
  const enabledHarnesses = new Set(neededHarnesses(agents).map(({ harness }) => harness))
  return (
    Object.entries(machine.harnesses ?? {}) as [keyof SetupFacts['harnesses'], HarnessFacts][]
  ).flatMap(([harness, facts]) => {
    if (!HARNESS_MCP_CATALOGUE[harness].architectSession && !enabledHarnesses.has(harness))
      return []
    return proposeHarnessRegistrations(harness, facts, servers, questions, notices)
  })
}

export function deriveKeyPrefix(name: string, occupied: ReadonlySet<string>): string {
  const letters = name
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .replace(/^[^A-Z]+/, '')
  const base = (letters || 'P').slice(0, 5)
  for (let suffix = 0; ; suffix++) {
    const tail = suffix === 0 ? '' : String(suffix)
    const candidate = `${base.slice(0, 5 - tail.length)}${tail}`
    if (candidate !== 'TASK' && !occupied.has(candidate)) return candidate
  }
}

function ghSignedOutFix(probe: GitHubTokenProbe): string {
  return probe.state === 'unreadable'
    ? probe.reason
    : `gh auth login --hostname github.com; or ${githubTokenSetRemedy()}`
}

function systemdLingerMessage(schedules: SetupFacts['schedules']): string {
  return schedules.some(
    ({ label, installed }) => label === RECORD_TUNNEL_SCHEDULE_LABEL && installed,
  )
    ? 'systemd user timers and the record tunnel stop at logout because linger is off'
    : 'systemd user timers stop at logout because linger is off'
}

function dockerNotices(machine: SetupFacts, repositories: RepositoryFacts[]): SetupNotice[] {
  if ((machine.machineLevel !== 'full' && machine.machineLevel !== null) || !machine.docker)
    return []
  return dockerPrerequisiteNotices({
    platform: machine.os.platform,
    arch: machine.os.arch,
    docker: machine.docker,
    projects: repositories
      .filter(({ runsThroughDocker }) => runsThroughDocker)
      .map(({ name }) => name),
  })
}

function wslSystemdNotices(machine: SetupFacts, schedulesRequired: boolean): SetupNotice[] {
  const fix = schedulesRequired ? wslSystemdRemedy(machine) : null
  return fix
    ? [{ message: 'systemd user manager is unavailable in WSL', fix, blocking: false }]
    : []
}

function machineNotices(
  machine: SetupFacts,
  githubTokenProbe: GitHubTokenProbe,
  repositories: RepositoryFacts[],
): SetupNotice[] {
  const notices: SetupNotice[] = []
  const nodeNotice = developerNodeNotice({
    installationKind: machine.installationKind,
    nodePath: machine.node?.path ?? null,
    nodeVersion: machine.node?.version ?? null,
  })
  if (nodeNotice) notices.push({ ...nodeNotice, blocking: false })
  if (!machine.git.path)
    notices.push({ message: 'git is missing', fix: 'install git', blocking: true })
  if (!machine.gh.path)
    notices.push({ message: 'gh is missing', fix: 'install gh', blocking: true })
  else if (!machine.gh.loggedIn)
    notices.push({
      message: 'gh is signed out',
      fix: ghSignedOutFix(githubTokenProbe),
      blocking: true,
    })
  if (
    (machine.machineLevel === 'full' || machine.machineLevel === null) &&
    !machine.sandboxRuntime.available
  ) {
    for (const fix of machine.sandboxRuntime.fixes) {
      notices.push({
        message: machine.sandboxRuntime.condition,
        fix,
        blocking: false,
      })
    }
  }
  notices.push(...dockerNotices(machine, repositories))
  if (machine.installationKind === 'distribution' && machine.os?.platform === 'linux') {
    const schedulesRequired =
      (machine.schedules ?? []).some(({ installed }) => installed) ||
      machine.machineLevel === 'full' ||
      machine.machineLevel === null
    notices.push(...wslSystemdNotices(machine, schedulesRequired))
    if (machine.scheduleLinger === false && schedulesRequired) {
      notices.push({
        message: systemdLingerMessage(machine.schedules ?? []),
        fix: `loginctl enable-linger ${machine.scheduleUser ?? '<user>'}`,
        blocking: false,
      })
    }
  } else if (
    machine.installationKind === 'distribution' &&
    (machine.os?.platform === undefined || !schedulePlatformSupported(machine.os.platform))
  ) {
    notices.push({
      message: `${MAINTENANCE_SCHEDULE_DESCRIPTION} are unsupported on ${machine.os?.platform ?? 'this platform'}`,
      fix: null,
      blocking: false,
    })
  }
  return notices
}

const UNREGISTERED_HARNESSES = [
  { fact: harnessCatalogueName('claude-code')!, harness: 'claude-code' },
  { fact: 'opencode', harness: 'opencode' },
  { fact: 'goose', harness: 'goose' },
] as const

function builtInAgentNotice(
  name: 'codex' | 'grok',
  machine: SetupFacts,
  agent: SetupAgent | undefined,
): SetupNotice | null {
  if (!agent) return null
  const harness = machine.harnesses?.[name]
  if (!agent.enabled) {
    return harness?.path && harness.auth === 'signed-in'
      ? {
          message: `${name} harness is installed and signed in but the ${name} agent is disabled`,
          fix: `${PLATFORM_SLUG} agent set ${name} --enabled true`,
          blocking: false,
        }
      : null
  }
  if (!harness?.path) return null
  if (harness.auth === 'signed-out') {
    return {
      message: `${name} agent is enabled but the ${name} harness is not signed in`,
      fix: `sign in to ${name}, or ${PLATFORM_SLUG} agent set ${name} --enabled false --reason "${name} is not signed in on this machine"`,
      blocking: false,
    }
  }
  if (harness.auth === 'unknown') {
    return {
      message: `the sign-in state of ${name} could not be established`,
      fix: `check ${name} sign-in and re-run ${PLATFORM_SLUG} machine setup plan`,
      blocking: false,
    }
  }
  return !agent.probePassed
    ? {
        message: `${name} harness is installed and signed in but the ${name} agent cannot take repository work until it is probed`,
        fix: `${PLATFORM_SLUG} agent probe ${name}`,
        blocking: false,
      }
    : null
}

function proposeHarnessInstalls(
  machine: SetupFacts,
  agents: SetupAgent[],
  questions: SetupQuestion[],
  notices: SetupNotice[],
): SetupHarnessInstallProposal[] {
  return neededHarnesses(agents).flatMap(({ harness, agents: agentNames }) => {
    if (machine.harnesses?.[harness]?.path) return []
    const route = harnessInstallRoute(harness, machine.os.platform)
    if (!route) {
      notices.push({
        message: `${harness} is needed by enabled agent(s) ${agentNames.join(', ')} but is not installed, and setup has no install route for ${machine.os.platform}`,
        fix: `${harnessDocumentation(harness)}, or ${agentNames
          .map(
            (name) =>
              `${PLATFORM_SLUG} agent set ${name} --enabled false --reason "${harness} is not installed on this machine"`,
          )
          .join('; ')}`,
        blocking: false,
      })
      return []
    }
    const missing = missingHarnessInstallPrerequisites(route, machine.harnessInstallPrerequisites)
    if (missing.length) {
      const notice = harnessInstallPrerequisiteNotice(harness, agentNames, missing)
      notices.push(notice)
      return []
    }
    const questionId = harnessInstallQuestionId(harness)
    questions.push({
      id: questionId,
      question: `Install ${harness}? Runs: \`${route.command}\``,
      options: [
        {
          id: 'install',
          label: 'Install',
          why: `Runs the documented ${harness} install command.`,
        },
        {
          id: 'skip',
          label: 'Skip',
          why: `Leaves ${harness} uninstalled and reports the command to run by hand.`,
        },
      ],
      recommendation: 'install',
      why: `An enabled local agent needs the missing ${harness} harness.`,
    })
    return [{ harness, questionId, route }]
  })
}

function agentNotices(machine: SetupFacts, agents: SetupAgent[]): SetupNotice[] {
  const notices: SetupNotice[] = []
  for (const name of ['codex', 'grok'] as const) {
    const agent = agents.find((candidate) => candidate.name === name)
    const notice = builtInAgentNotice(name, machine, agent)
    if (notice) notices.push(notice)
  }
  for (const candidate of UNREGISTERED_HARNESSES) {
    if (
      machine.harnesses?.[candidate.fact]?.path &&
      !agents.some((agent) => agent.harness === candidate.harness)
    ) {
      notices.push({
        message: `${candidate.harness} harness is installed but unregistered`,
        fix: `${PLATFORM_SLUG} agent add <name> --harness ${candidate.harness} --backend <backend> --model <model>`,
        blocking: false,
      })
    }
  }
  return notices
}

function unsafeRecipeNotice(repository: RepositoryFacts, reason: string): SetupNotice {
  return {
    message: `refusing inferred worktree recipe ${INFERRED_RECIPE_PATH} for ${repository.name}: ${reason}`,
    fix: `replace ${INFERRED_RECIPE_PATH} with a regular file inside ${repository.path}`,
    blocking: false,
    folderPath: repository.path,
  }
}

function proposeProjectToolchain(
  repository: RepositoryFacts,
  current: Project | null,
  questions: SetupQuestion[],
  notices: SetupNotice[],
  resolveLifecycle: SetupLifecycleResolver,
): {
  gate: string | null
  recipeQuestionId: string | null
  recipeContent: string | null
  recoverRecipePointer: boolean
  recipeActivationAnswer: 'write' | 'activate' | null
} {
  const gate = current?.settings.gate ?? proposedGate(repository)
  if (!current?.settings.gate && !gate) {
    notices.push({
      message: `no gate was detected for ${repository.name}`,
      fix: `${PLATFORM_SLUG} project set ${current?.name ?? repository.name} --settings '{"gate":"..."}'`,
      blocking: false,
      folderPath: repository.path,
    })
  }
  const recipeContent = inferredRecipeContent(repository)
  const lifecycle = resolveLifecycle(current?.settings.worktree, repository.defaultConfigExists)
  if (lifecycle.form !== 'none' || !recipeContent) {
    return {
      gate,
      recipeQuestionId: null,
      recipeContent,
      recoverRecipePointer: false,
      recipeActivationAnswer: null,
    }
  }
  if (repository.inferredRecipeFile.status === 'unsafe') {
    notices.push(unsafeRecipeNotice(repository, repository.inferredRecipeFile.reason))
    return {
      gate,
      recipeQuestionId: null,
      recipeContent,
      recoverRecipePointer: false,
      recipeActivationAnswer: null,
    }
  }
  if (repository.inferredRecipeFile.status === 'regular') {
    if (repository.inferredRecipeFile.content === recipeContent) {
      return {
        gate,
        recipeQuestionId: null,
        recipeContent,
        recoverRecipePointer: true,
        recipeActivationAnswer: null,
      }
    }
    const recipeQuestionId = questionId(repository.path, 'worktree-recipe')
    let createSteps = 'could not be parsed'
    try {
      const parsed = Bun.JSONC.parse(repository.inferredRecipeFile.content) as {
        worktree?: { create?: unknown }
      }
      createSteps = JSON.stringify(parsed?.worktree?.create ?? [], null, 2)
    } catch {
      // The question still says that its create steps could not be reviewed structurally.
    }
    questions.push({
      id: recipeQuestionId,
      folderPath: repository.path,
      question: `${INFERRED_RECIPE_PATH} already exists for ${repository.name}. Activate it as written?\nCreate steps: ${createSteps}`,
      options: [
        {
          id: 'keep-inactive',
          label: 'Keep inactive',
          why: 'Leaves the existing file present without registering it as the worktree recipe.',
        },
        {
          id: 'activate',
          label: 'Activate as written',
          why: `Registers ${INFERRED_RECIPE_PATH}; its create steps will run when worktrees are created.`,
        },
      ],
      recommendation: 'keep-inactive',
      why: 'The existing file differs from the recipe setup would generate now and must be reviewed before activation.',
    })
    return {
      gate,
      recipeQuestionId,
      recipeContent,
      recoverRecipePointer: false,
      recipeActivationAnswer: 'activate',
    }
  }
  const recipeQuestionId = questionId(repository.path, 'worktree-recipe')
  questions.push({
    id: recipeQuestionId,
    folderPath: repository.path,
    question: `Write an inferred Files-level worktree recipe for ${repository.name}?`,
    options: [
      {
        id: 'write',
        label: 'Write recipe',
        why: `Creates ${INFERRED_RECIPE_PATH} with a frozen dependency install step.`,
      },
      {
        id: 'skip',
        label: 'Skip',
        why: 'Leaves the repository and its worktree recipe setting unchanged.',
      },
    ],
    recommendation: 'write',
    why: 'A tracked recipe gives writing worktrees the project dependencies without adding environment, database, or serve access.',
  })
  return {
    gate,
    recipeQuestionId,
    recipeContent,
    recoverRecipePointer: false,
    recipeActivationAnswer: 'write',
  }
}

function recoveredWorktreeSettings(
  current: Project | null,
  recoverRecipePointer: boolean,
): Pick<ProjectSettings, 'worktree'> | Record<string, never> {
  if (!recoverRecipePointer) return {}
  return {
    worktree: {
      ...current?.settings.worktree,
      recipePath: INFERRED_RECIPE_PATH,
    },
  }
}

function proposePrefix(
  repository: RepositoryFacts,
  current: Project | null,
  occupied: Set<string>,
  questions: SetupQuestion[],
): { prefixQuestionId: string | null; proposedPrefix?: string } {
  if ((current?.settings.keyPrefixes ?? []).length > 0) return { prefixQuestionId: null }
  const proposedPrefix = deriveKeyPrefix(repository.name, occupied)
  occupied.add(proposedPrefix)
  const prefixQuestionId = questionId(repository.path, 'key-prefix')
  questions.push({
    id: prefixQuestionId,
    folderPath: repository.path,
    question: `Which task key prefix should ${repository.name} use?`,
    options: [
      {
        id: proposedPrefix,
        label: proposedPrefix,
        why: 'Uppercase letters and digits derived from the repository name and unique in the register.',
      },
    ],
    recommendation: proposedPrefix,
    why: 'Every project needs a short, unique task key prefix for attribution.',
  })
  return { prefixQuestionId, proposedPrefix }
}

function proposeTrunk(
  repository: RepositoryFacts,
  current: Project | null,
  questions: SetupQuestion[],
  notices: SetupNotice[],
): { trunkQuestionId: string | null; proposedTrunk?: string } {
  if (current?.settings.trunk)
    return { trunkQuestionId: null, proposedTrunk: current.settings.trunk }
  if (!repository.currentBranch) {
    notices.push({
      message: repository.remoteDefaultBranch
        ? `${repository.name} has detached HEAD; remote default is ${repository.remoteDefaultBranch}; leaving trunk unset`
        : `${repository.name} has detached HEAD; leaving trunk unset`,
      fix: null,
      blocking: false,
      folderPath: repository.path,
    })
    return { trunkQuestionId: null }
  }
  if (
    !repository.remoteDefaultBranch ||
    repository.remoteDefaultBranch === repository.currentBranch
  )
    return { trunkQuestionId: null, proposedTrunk: repository.currentBranch }
  const trunkQuestionId = questionId(repository.path, 'trunk')
  questions.push({
    id: trunkQuestionId,
    folderPath: repository.path,
    question: `Which trunk setting should ${repository.name} use?`,
    options: [
      {
        id: 'unset',
        label: 'Leave trunk unset',
        why: `The register requires trunk to be the checked-out branch, and the remote default is ${repository.remoteDefaultBranch}.`,
        effect: { trunk: null },
      },
      {
        id: 'current',
        label: `Use the current branch ${repository.currentBranch} as trunk`,
        why: 'The current symbolic HEAD is the only branch the register can accept now.',
        effect: { trunk: repository.currentBranch },
      },
    ],
    recommendation: 'unset',
    why: 'The checked-out branch and remote default disagree.',
  })
  notices.push({
    message: `check out ${repository.remoteDefaultBranch} and re-run setup to declare it as trunk`,
    fix: `git -C ${repository.path} switch ${repository.remoteDefaultBranch}`,
    blocking: false,
    folderPath: repository.path,
  })
  return { trunkQuestionId }
}

function proposeRepository(
  repository: RepositoryFacts,
  register: Project[],
  occupied: Set<string>,
  questions: SetupQuestion[],
  notices: SetupNotice[],
  resolveLifecycle: SetupLifecycleResolver,
): SetupProposal {
  if (repository.inspectionTimedOut)
    notices.push({
      message: `git inspection timed out for ${repository.name} at ${repository.path}`,
      fix: `git -C ${repository.path} status`,
      blocking: true,
      folderPath: repository.path,
    })
  const current = register.find((project) => project.path === repository.path) ?? null
  const { prefixQuestionId, proposedPrefix } = proposePrefix(
    repository,
    current,
    occupied,
    questions,
  )
  const { trunkQuestionId, proposedTrunk } = proposeTrunk(repository, current, questions, notices)
  const { gate, recipeQuestionId, recipeContent, recoverRecipePointer, recipeActivationAnswer } =
    proposeProjectToolchain(repository, current, questions, notices, resolveLifecycle)
  const settings: ProjectSettings = {
    ...current?.settings,
    ...(proposedPrefix ? { keyPrefixes: [proposedPrefix] } : {}),
    ...(current?.settings.tracker
      ? { tracker: current.settings.tracker }
      : { tracker: { kind: 'hub', protocol: 'hub' } }),
    ...(proposedTrunk ? { trunk: proposedTrunk } : {}),
    ...(gate ? { gate } : {}),
    ...recoveredWorktreeSettings(current, recoverRecipePointer),
  }
  return {
    repository,
    current,
    project: {
      name: current?.name ?? repository.name,
      path: repository.path,
      stack: current?.stack ?? repository.stack,
      settings,
    },
    prefixQuestionId,
    trunkQuestionId,
    recipeQuestionId,
    recipeActivationAnswer,
    recipeContent,
  }
}

export function proposeSetup(
  resolveLifecycle: SetupLifecycleResolver,
  machine: SetupFacts,
  repositories: RepositoryFacts[],
  register: Project[],
  agents: SetupAgent[],
  repositoryNotices: SetupNotice[] = [],
  servers: McpServer[] = [],
  hostedProjectNames: readonly string[] = [],
  credentialTrustFacts: readonly SetupCredentialTrustFact[] = [],
  githubTokenProbe: GitHubTokenProbe = { state: 'not-set' },
  hostedCloneProjects: readonly SetupCloneCandidate[] = [],
): SetupPlan {
  const occupied = new Set(
    register
      .flatMap((project) => project.settings.keyPrefixes ?? [])
      .map((prefix) => prefix.toUpperCase()),
  )
  const questions: SetupQuestion[] = [globalUseQuestion(machine), machineLevelQuestion(machine)]
  const notices = [
    ...machineNotices(machine, githubTokenProbe, repositories),
    ...agentNotices(machine, agents),
    ...repositoryNotices,
    ...providerCredentialTrustNotices(credentialTrustFacts),
  ]
  const harnessInstalls = proposeHarnessInstalls(machine, agents, questions, notices)
  const registrations = proposeMcpRegistrations(machine, agents, servers, questions, notices)
  const proposals = repositories.map((repository) =>
    proposeRepository(repository, register, occupied, questions, notices, resolveLifecycle),
  )
  const hosted = new Set(hostedProjectNames)
  const cloneProjects: NonNullable<SetupPlan['cloneProjects']> = []
  for (const project of hostedCloneProjects) {
    if (project.alreadyLocal || project.existingTarget) continue
    const path = project.path
    if (!project.repository) {
      notices.push({
        message: project.missingCheckoutMessage,
        fix: `${PLATFORM_SLUG} project set ${project.name} --settings '{"repository":"<owner>/<name>"}'`,
        blocking: false,
      })
      continue
    }
    if (!machine.gh.path) {
      notices.push({
        message: `${project.name} cannot be cloned because gh is not installed`,
        fix: 'install gh',
        blocking: false,
      })
      continue
    }
    if (!machine.gh.loggedIn && githubTokenProbe.state !== 'resolved') {
      notices.push({
        message: `${project.name} cannot be cloned until gh is signed in`,
        fix: ghSignedOutFix(githubTokenProbe),
        blocking: false,
      })
      continue
    }
    cloneProjects.push({ project: { ...project, repository: project.repository }, path })
  }
  return {
    facts: { machine, repositories },
    proposals,
    registrations,
    harnessInstalls,
    questions,
    notices,
    githubTokenProbe,
    cloneProjects,
    folderSelection: {
      options: repositories.map(({ path, name }) => ({ path, name })),
      defaults: repositories
        .filter(
          (repository) =>
            register.some((project) => project.path === repository.path) ||
            hosted.has(repository.name),
        )
        .map((repository) => repository.path),
    },
  }
}
