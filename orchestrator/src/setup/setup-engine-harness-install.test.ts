import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { proposeSetup, type SetupAgent } from './setup-engine.ts'
import type { SetupFacts } from './setup-facts.ts'
import { HARNESS_MCP_CATALOGUE } from './setup-mcp.ts'
import { planSetupActions, recommendedAnswers } from './setup-planner.ts'

const machine = {
  machineLevel: 'full',
  globalUse: 'on',
  installationKind: null,
  schedules: [],
  scheduleLinger: null,
  scheduleUser: null,
  keystore: { value: 'keychain', source: { kind: 'default' }, keychainUsable: true },
  recordApiUrl: 'https://api.example.test',
  recordApiConfigured: true,
  os: { platform: 'darwin', arch: 'arm64', wsl: false },
  git: { path: '/bin/git', version: '1' },
  gh: { path: '/bin/gh', version: '1', loggedIn: true },
  sandboxRuntime: { available: true, fixes: [] },
} as unknown as SetupFacts

function machineWithHarness(
  name: keyof SetupFacts['harnesses'],
  path: string | null,
  platform: NodeJS.Platform,
): SetupFacts {
  return {
    ...machine,
    os: { platform, arch: 'x64', wsl: false },
    harnessInstallPrerequisites: { curl: true, tar: true, bzip2: true },
    harnesses: {
      claude: { path: null, mcpPath: null, version: null, auth: 'unknown', mcp: null },
      codex: { path: null, mcpPath: null, version: null, auth: 'unknown', mcp: null },
      grok: { path: null, mcpPath: null, version: null, auth: 'unknown', mcp: null },
      opencode: { path: null, mcpPath: null, version: null, auth: 'unknown', mcp: null },
      goose: { path: null, mcpPath: null, version: null, auth: 'unknown', mcp: null },
      [name]: {
        path,
        mcpPath: path,
        version: path ? '1' : null,
        auth: path ? 'signed-in' : 'unknown',
        mcp: null,
      },
    },
  }
}

test('missing goose bzip2 prerequisite gives an apt notice instead of an install question', () => {
  const plan = proposeSetup(
    resolveLifecycle,
    {
      ...machineWithHarness('goose', null, 'linux'),
      harnessInstallPrerequisites: { curl: true, tar: true, bzip2: false },
    },
    [],
    [],
    [agent('goose', true)],
  )
  expect(plan.questions.some(({ id }) => id === 'harness:goose:install')).toBe(false)
  expect(plan.notices).toContainEqual({
    message:
      'goose is needed by enabled agent(s) goose-agent, but its install route needs bzip2, which is not installed',
    fix: `sudo apt-get install -y bzip2, then rerun ${PLATFORM_SLUG} machine setup plan`,
    blocking: false,
  })
})

test('unknown harness prerequisite facts still offer the install question', () => {
  const plan = proposeSetup(
    resolveLifecycle,
    {
      ...machineWithHarness('goose', null, 'linux'),
      harnessInstallPrerequisites: {},
    },
    [],
    [],
    [agent('goose', true)],
  )
  expect(plan.questions.some(({ id }) => id === 'harness:goose:install')).toBe(true)
  expect(plan.notices.some(({ message }) => message.includes('which is not installed'))).toBe(false)
})

const installCommands = {
  codex: {
    darwin: 'brew install --cask codex',
    linux: 'curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh',
  },
  grok: {
    darwin: 'curl -fsSL https://x.ai/cli/install.sh | bash',
    linux: 'curl -fsSL https://x.ai/cli/install.sh | bash',
  },
  goose: {
    darwin: 'brew install block-goose-cli',
    linux:
      'curl -fsSL https://github.com/aaif-goose/goose/releases/download/stable/download_cli.sh | CONFIGURE=false bash',
  },
} as const

const resolveLifecycle = () => ({ form: 'none' as const })
const agent = (harness: 'codex' | 'grok' | 'goose', enabled: boolean): SetupAgent => ({
  name: harness === 'goose' ? 'goose-agent' : harness,
  harness,
  enabled,
  probePassed: true,
})

for (const harness of ['codex', 'grok', 'goose'] as const) {
  for (const platform of ['darwin', 'linux', 'win32'] as const) {
    test(`${harness} install decision on ${platform}`, () => {
      const plan = proposeSetup(
        resolveLifecycle,
        machineWithHarness(harness, null, platform),
        [],
        [],
        [agent(harness, true)],
      )
      const id = `harness:${harness}:install`
      const question = plan.questions.find((item) => item.id === id)
      if (platform === 'win32') {
        expect(question).toBeUndefined()
        expect(plan.notices).toContainEqual(
          expect.objectContaining({
            fix: expect.stringContaining(HARNESS_MCP_CATALOGUE[harness].documentation),
            blocking: false,
          }),
        )
        return
      }
      const command = installCommands[harness][platform]
      expect(question).toMatchObject({
        question: `Install ${harness}? Runs: \`${command}\``,
        recommendation: 'install',
        options: [
          expect.objectContaining({ id: 'install' }),
          expect.objectContaining({ id: 'skip' }),
        ],
      })
      expect(plan.notices).toEqual([])
      expect(planSetupActions(plan, recommendedAnswers(plan))).toContainEqual({
        kind: 'install-harness',
        harness,
        route: HARNESS_MCP_CATALOGUE[harness].install[platform],
      })
      expect(planSetupActions(plan, { ...recommendedAnswers(plan), [id]: 'skip' })).toContainEqual({
        kind: 'skip-harness-install',
        harness,
        route: HARNESS_MCP_CATALOGUE[harness].install[platform],
      })
    })
  }

  test(`${harness} present has no install decision`, () => {
    const plan = proposeSetup(
      resolveLifecycle,
      machineWithHarness(harness, `/bin/${harness}`, 'darwin'),
      [],
      [],
      [agent(harness, true)],
    )
    expect(plan.questions.some(({ id }) => id === `harness:${harness}:install`)).toBe(false)
    expect(plan.notices).toEqual([])
  })

  test(`${harness} disabled has no install decision`, () => {
    const plan = proposeSetup(
      resolveLifecycle,
      machineWithHarness(harness, null, 'darwin'),
      [],
      [],
      [agent(harness, false)],
    )
    expect(plan.questions.some(({ id }) => id === `harness:${harness}:install`)).toBe(false)
    expect(plan.notices).toEqual([])
  })
}

test('claude-code agent without claude gets the documentation notice', () => {
  const plan = proposeSetup(
    resolveLifecycle,
    machineWithHarness('claude', null, 'darwin'),
    [],
    [],
    [{ name: 'claude-agent', harness: 'claude-code', enabled: true, probePassed: true }],
  )
  expect(plan.questions.some(({ id }) => id === 'harness:claude:install')).toBe(false)
  expect(plan.notices).toContainEqual({
    message:
      'claude is needed by enabled agent(s) claude-agent but is not installed, and setup has no install route for darwin',
    fix: `${HARNESS_MCP_CATALOGUE.claude.documentation}, or ${PLATFORM_SLUG} agent set claude-agent --enabled false --reason "claude is not installed on this machine"`,
    blocking: false,
  })
})
