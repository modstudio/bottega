import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { LEGACY_ORCHESTRATOR_DATABASE } from '../../../shared/state-directory.ts'
import { machine } from '../../test/fixtures/setup-engine.ts'
import {
  addAgent,
  agentRowDeclarationWithEnablement,
  agentRows,
  removeAgent,
} from '../agent/agent-registry.ts'
import type { Project } from '../project/projects.ts'
import { relativePathsSet } from '../recipe/recipe-relative-paths.ts'
import type { RecordSpaceAgent } from '../record/record-space-agents.ts'
import { resolveWorktreeLifecycle } from '../worktree/worktree-lifecycle.ts'
import { GIT_CORE_PPA_REMEDY } from './linux-host-notices.ts'
import type { RepositoryFacts } from './repository-facts-types.ts'
import type { LocalAgentDeclaration } from './setup-agent-declarations.ts'
import type { SetupPlan } from './setup-engine.ts'
import { proposeSetup } from './setup-engine.ts'
import type { PreparedStateFileMigration } from './setup-environment.ts'
import { LEGACY_MCP_TOOL_PREFIX } from './setup-mcp-config.ts'
import { planSetupActions, recommendedAnswers, type SetupAction } from './setup-planner.ts'
import {
  addDeclaredAgentsToPlan,
  addMcpConfigMigrations,
  createSetupService,
  includeRegisteredMainStackDockerUse,
  setupService,
} from './setup-service.ts'

const temporary: string[] = []
afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})

test('a registered main stack marks its matching repository as Docker-run', () => {
  const repository = {
    path: '/work/compose-project',
    runsThroughDocker: false,
  } as RepositoryFacts
  const registered = {
    path: repository.path,
    settings: { mainStack: { consumers: [] } },
  } as unknown as Project
  expect(includeRegisteredMainStackDockerUse([repository], [registered])).toEqual([
    { ...repository, runsThroughDocker: true },
  ])
})

test('a malformed project MCP configuration becomes a notice while valid siblings still migrate', () => {
  const home = mkdtempSync(join(tmpdir(), 'setup-service-home-'))
  const project = mkdtempSync(join(tmpdir(), 'setup-service-project-'))
  temporary.push(home, project)
  mkdirSync(join(project, '.claude'))
  const malformed = join(project, '.claude', 'settings.json')
  const valid = join(project, '.claude', 'settings.local.json')
  writeFileSync(malformed, '{not json')
  writeFileSync(
    valid,
    JSON.stringify({ permissions: { allow: [`${LEGACY_MCP_TOOL_PREFIX}get_doc`] } }),
  )
  const plan = { notices: [] } as unknown as SetupPlan

  addMcpConfigMigrations(plan, home, [project])

  expect(plan.notices).toHaveLength(1)
  expect(plan.notices[0]?.message).toContain(malformed)
  expect(plan.notices[0]?.message).toContain('JSON')
  expect(plan.notices[0]?.fix).toContain('fix or remove')
  expect(plan.mcpConfigMigrations?.map((migration) => migration.path)).toEqual([valid])
})

const emptyPlan = (): SetupPlan => ({
  facts: { machine: {} as SetupPlan['facts']['machine'], repositories: [] },
  proposals: [],
  registrations: [],
  harnessInstalls: [],
  questions: [],
  notices: [],
  folderSelection: { options: [], defaults: [] },
})

const declarationWith = (overrides: Partial<RecordSpaceAgent> = {}): RecordSpaceAgent => ({
  name: 'codex-team',
  harness: 'codex',
  backend: 'vendor',
  model: 'gpt',
  baseUrl: null,
  transport: 'cli',
  provider: null,
  apiKeySecret: 'team-key',
  requestSettings: null,
  jobs: null,
  preferredJobs: null,
  maxConcurrent: null,
  contextTokens: null,
  routeMetered: false,
  trainsOnInputs: false,
  secondOnly: false,
  operatedBy: 'vendor',
  billing: 'subscription',
  enabled: true,
  disabledReason: null,
  ...overrides,
})
const declaration = (): RecordSpaceAgent => declarationWith()

test('declared agents are offered for registration and get probe remedies without a project', async () => {
  const plan = emptyPlan()
  await addDeclaredAgentsToPlan(plan, [], [], async () => ({
    kind: 'read',
    space: { id: 'space-a', slug: 'team' },
    agents: [declaration()],
  }))

  expect(plan.questions).toContainEqual(
    expect.objectContaining({
      id: 'register-agents',
      question: 'Register 1 agents the space declares?',
      recommendation: 'register',
    }),
  )
  expect(plan.notices).toContainEqual(
    expect.objectContaining({
      message: 'space agent codex-team cannot be probed because no project is registered',
      fix: `${PLATFORM_SLUG} project add <path>, then ${PLATFORM_SLUG} agent probe codex-team`,
    }),
  )
})

test('a disabled unprobed declared agent is not offered for probing', async () => {
  const plan = emptyPlan()
  const local: LocalAgentDeclaration = {
    ...declaration(),
    enabled: false,
    probedAt: null,
  }
  await addDeclaredAgentsToPlan(
    plan,
    [local],
    [{ path: '/project' }] as Parameters<typeof addDeclaredAgentsToPlan>[2],
    async () => ({
      kind: 'read',
      space: { id: 'space-a', slug: 'team' },
      agents: [declaration()],
    }),
  )

  expect(plan.agentDeclarations?.existingProbeNames).toEqual([])
  expect(plan.questions).not.toContainEqual(expect.objectContaining({ id: 'probe-agents' }))
})

test('space-disabled local agents are offered as one recommended disable action', async () => {
  const plan = emptyPlan()
  const local: LocalAgentDeclaration = { ...declaration(), enabled: true, probedAt: null }
  await addDeclaredAgentsToPlan(plan, [local], [], async () => ({
    kind: 'read',
    space: { id: 'space-a', slug: 'team' },
    agents: [declarationWith({ enabled: false, disabledReason: 'subscription ended' })],
  }))

  expect(plan.questions).toContainEqual(
    expect.objectContaining({
      id: 'apply-space-disabled',
      recommendation: 'apply',
      question: expect.stringContaining('codex-team: subscription ended'),
    }),
  )
  expect(plan.agentDeclarations?.disablements).toEqual([
    { name: 'codex-team', reason: 'subscription ended' },
  ])
})

test('a space-enabled locally disabled agent produces only a notice with the local reason', async () => {
  const plan = emptyPlan()
  const local: LocalAgentDeclaration = {
    ...declaration(),
    enabled: false,
    disabledReason: 'machine credential unavailable',
    probedAt: null,
  }
  await addDeclaredAgentsToPlan(plan, [local], [], async () => ({
    kind: 'read',
    space: { id: 'space-a', slug: 'team' },
    agents: [declaration()],
  }))

  expect(plan.notices).toContainEqual({
    message:
      'space agent codex-team is enabled in the space but disabled locally: machine credential unavailable',
    fix: `${PLATFORM_SLUG} agent set codex-team --enabled true`,
    blocking: false,
  })
  expect(plan.agentDeclarations?.registrations).toEqual([])
  expect(plan.agentDeclarations?.disablements).toEqual([])
  expect(plan.questions).toEqual([])
})

test('an existing row without a declared window plans the hosted window without drift', async () => {
  const plan = emptyPlan()
  const local: LocalAgentDeclaration = {
    ...declaration(),
    contextTokens: null,
    probedAt: '2026-12-09T00:00:00.000Z',
  }
  await addDeclaredAgentsToPlan(plan, [local], [], async () => ({
    kind: 'read',
    space: { id: 'space-a', slug: 'team' },
    agents: [declarationWith({ contextTokens: 200_000 })],
  }))

  expect(plan.agentDeclarations?.contextUpdates).toEqual([
    { name: 'codex-team', contextTokens: 200_000 },
  ])
  expect(plan.notices).not.toContainEqual(
    expect.objectContaining({ message: expect.stringContaining('contextTokens') }),
  )
})

test('setup applies a hosted window to the existing local agent row', async () => {
  const name = 'setup-hosted-context-fixture'
  addAgent(name, { harness: 'codex', backend: 'vendor', model: 'gpt' })
  try {
    const current = agentRows().find((row) => row.name === name)!
    const local: LocalAgentDeclaration = {
      ...agentRowDeclarationWithEnablement(current),
      probedAt: current.probed_at,
    }
    const plan = emptyPlan()
    await addDeclaredAgentsToPlan(plan, [local], [], async () => ({
      kind: 'read',
      space: { id: 'space-a', slug: 'team' },
      agents: [declarationWith({ name, contextTokens: 200_000 })],
    }))

    const results = await setupService.applyPreparedActions(planSetupActions(plan, {}), null)
    const updated = agentRows().find((row) => row.name === name)!

    expect(results).toContainEqual(
      expect.objectContaining({ kind: 'set-agent-contexts', status: 'applied' }),
    )
    expect(JSON.parse(updated.caps)).toMatchObject({
      contextTokens: 200_000,
      contextDeclared: true,
    })
  } finally {
    removeAgent(name)
  }
})

test('different declared windows offer both reconciliation directions', async () => {
  const plan = emptyPlan()
  const local: LocalAgentDeclaration = {
    ...declaration(),
    contextTokens: 100_000,
    probedAt: '2026-12-09T00:00:00.000Z',
  }
  await addDeclaredAgentsToPlan(plan, [local], [], async () => ({
    kind: 'read',
    space: { id: 'space-a', slug: 'team' },
    agents: [declarationWith({ contextTokens: 200_000 })],
  }))

  expect(plan.notices).toContainEqual({
    message: 'space agent codex-team differs from its local row: contextTokens',
    fix: `${PLATFORM_SLUG} agent set codex-team --context-tokens 200000, or ${PLATFORM_SLUG} agent share codex-team --space team`,
    blocking: false,
  })
})

test('an unreadable declaration read becomes a non-blocking sign-in notice', async () => {
  const plan = emptyPlan()
  await addDeclaredAgentsToPlan(plan, [], [], async () => ({
    kind: 'unreadable',
    cause: 'signed out',
  }))
  expect(plan.notices).toEqual([
    {
      message: 'space agent declarations could not be read: signed out',
      fix: `${PLATFORM_SLUG} record sign-in`,
      blocking: false,
    },
  ])
})

const preparedMigration = {
  directory: '/backup/state-file',
  manifest: { version: 1, files: [], register: [], secrets: [], settings: [] },
} as PreparedStateFileMigration

test('an answers refusal reverses a state-file move before actions begin', async () => {
  const events: string[] = []
  const service = createSetupService({
    plan: async () => emptyPlan(),
    prepareStateFileMigration: async () => preparedMigration,
    reverseStateFileMigration: async () => {
      events.push('reversed')
      return 'reversed state-file move'
    },
    applyActions: async () => {
      events.push('applied')
      return []
    },
  })

  await expect(service.apply([], null)).rejects.toThrow('reversed state-file move')
  expect(events).toEqual(['reversed'])
})

test('an old answers file with an extra id applies and names the ignored id in a notice', async () => {
  const plan = proposeSetup(resolveWorktreeLifecycle, machine, [], [], [])
  const answers = { ...recommendedAnswers(plan), 'retired:question': 'yes' }
  const applied: unknown[][] = []
  const service = createSetupService({
    plan: async () => plan,
    applyActions: async (actions) => {
      applied.push(actions)
      return []
    },
  })

  const outcome = await service.apply([], answers)
  expect(applied).toHaveLength(1)
  expect(outcome.plan.notices).toContainEqual({
    message: 'ignored answers for questions setup no longer asks: retired:question',
    fix: null,
    blocking: false,
  })
})

test('setup executes the same planned actions including SSH host publication once', async () => {
  const plan = emptyPlan()
  const applied: SetupAction[][] = []
  const service = createSetupService({
    plan: async () => plan,
    applyActions: async (actions) => {
      applied.push(actions)
      return []
    },
  })

  const outcome = await service.apply([], {})

  expect(applied).toEqual([outcome.actions])
  expect(outcome.actions.at(-1)).toEqual({ kind: 'publish-ssh-host' })
  expect(outcome.actions.filter(({ kind }) => kind === 'publish-ssh-host')).toHaveLength(1)
})

test('cancelling a prepared interactive setup reverses its state-file move', async () => {
  const events: string[] = []
  const service = createSetupService({
    plan: async () => emptyPlan(),
    prepareStateFileMigration: async () => preparedMigration,
    reverseStateFileMigration: async () => {
      events.push('reversed')
      return 'reversed state-file move'
    },
    applyActions: async () => [],
  })
  const prepared = await service.prepare([])

  await expect(service.cancel(prepared.migration)).resolves.toBe('reversed state-file move')
  expect(events).toEqual(['reversed'])
})

test('an action-boundary refusal reverses the move before setup reports it', async () => {
  const events: string[] = []
  const service = createSetupService({
    plan: async () => emptyPlan(),
    reverseStateFileMigration: async () => {
      events.push('reversed')
      return 'reversed state-file move'
    },
    applyActions: async () => {
      events.push('refused')
      throw new Error('authority changed')
    },
  })

  await expect(service.applyPreparedActions([], preparedMigration)).rejects.toThrow(
    'authority changed; reversed state-file move',
  )
  expect(events).toEqual(['refused', 'reversed'])
})

test('the setup service owns the pending state-file dry run and does not open the plan', async () => {
  let planCalls = 0
  const pending = {
    kind: 'migrate-state-file' as const,
    oldPath: `/state/${LEGACY_ORCHESTRATOR_DATABASE}`,
    newPath: '/state/orchestrator.db',
    status: 'planned' as const,
    message: 'the rest follows the move',
  }
  const service = createSetupService({
    plan: async () => {
      planCalls += 1
      return emptyPlan()
    },
    inspectStateFileMigration: async () => pending,
    applyActions: async () => [],
  })

  await expect(service.dryRun([])).resolves.toEqual({
    stateFileMigration: pending,
    diff: [pending],
  })
  expect(planCalls).toBe(0)
})

const recipeProject = { path: '/p', settings: { worktree: { recipePath: 'p.jsonc' } } }
const loaded = (relativePaths: boolean) =>
  (() => ({ ok: true, errors: [], recipe: { relativePaths } })) as unknown as Parameters<
    typeof relativePathsSet
  >[1]

function planWithOldGit(relativePathsRequired: boolean) {
  return proposeSetup(
    resolveWorktreeLifecycle,
    {
      ...machine,
      os: { ...machine.os, platform: 'linux' as const },
      hostPrerequisites: {
        gitPath: '/bin/git',
        gitVersion: '2.43.0',
        relativePathsRequired,
        ghPath: '/bin/gh',
        ghPrChecksBucket: true,
        gitIdentity: { name: true, email: true },
        gitleaksPath: '/bin/gitleaks',
        plistutilPath: '/bin/plistutil',
        clockSynchronized: true,
      },
    },
    [],
    [],
    [],
    [],
    [],
    [],
    [],
    { state: 'not-set' },
  )
}

test('a registered recipe that sets relativePaths makes the plan carry the git 2.48 notice', () => {
  const required = relativePathsSet([recipeProject], loaded(true))
  expect(required).toBe(true)
  expect(planWithOldGit(required).notices).toContainEqual(
    expect.objectContaining({ fix: GIT_CORE_PPA_REMEDY }),
  )
})

test('a registered recipe without relativePaths leaves the plan without the git 2.48 notice', () => {
  const required = relativePathsSet([recipeProject], loaded(false))
  expect(required).toBe(false)
  expect(planWithOldGit(required).notices.map(({ fix }) => fix)).not.toContain(GIT_CORE_PPA_REMEDY)
})
