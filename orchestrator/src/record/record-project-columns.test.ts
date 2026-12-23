import { describe, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  type HostedProjectColumns,
  hostedProjectColumns,
  hostedProjectSettings,
  PROJECT_SETTING_COLUMNS,
  PROJECT_SETTINGS_NOT_IMPORTED,
} from './record-project-columns.ts'

const samples = {
  agentKeys: {
    setting: { BOTTEGA_OPENROUTER: 'OPENROUTER_STARSHIP' },
    column: 'agentKeys',
    value: { BOTTEGA_OPENROUTER: 'OPENROUTER_STARSHIP' },
  },
  visibility: { setting: 'public', column: 'visibility', value: 'public' },
  repository: { setting: 'acme/probe', column: 'repository', value: 'acme/probe' },
  color: { setting: '#fff', column: 'color', value: '#fff' },
  colorDark: { setting: '#000', column: 'colorDark', value: '#000' },
  docs: { setting: { path: 'docs' }, column: 'docs', value: { path: 'docs' } },
  envPrefix: { setting: 'PROBE', column: 'envPrefix', value: 'PROBE' },
  gate: { setting: 'bun run check', column: 'gate', value: 'bun run check' },
  workerCheck: { setting: 'bun run lint', column: 'workerCheck', value: 'bun run lint' },
  gateInput: { setting: 'worktree', column: 'gateInput', value: 'worktree' },
  gateTooling: {
    setting: ['scripts/check.ts', 'scripts/checks/**'],
    column: 'gateTooling',
    value: ['scripts/check.ts', 'scripts/checks/**'],
  },
  focusedTests: {
    setting: { command: 'scripts/test-focused', args: ['--ci'] },
    column: 'focusedTests',
    value: { command: 'scripts/test-focused', args: ['--ci'] },
  },
  keyPrefixes: { setting: ['DEV'], column: 'keyPrefixes', value: ['DEV'] },
  managedContext: { setting: true, column: 'managedContext', value: true },
  mcp: { setting: { probe_tool: 'ping' }, column: 'mcpProbeTool', value: 'ping' },
  mcpServer: { setting: 'orch', column: 'mcpServer', value: 'orch' },
  productionBranch: { setting: 'production', column: 'productionBranch', value: 'production' },
  reference: {
    setting: { directory: 'docs/reference', publish: 'publish-reference' },
    column: 'reference',
    value: { directory: 'docs/reference', publish: 'publish-reference' },
  },
  release: {
    setting: { mergeQueue: true },
    column: 'release',
    value: { mergeQueue: true },
  },
  requireCleanMain: { setting: false, column: 'requireCleanMain', value: false },
  secretPaths: { setting: ['secret'], column: 'secretPaths', value: ['secret'] },
  signals: {
    setting: { sources: [{ name: 'errors', list: 'error_list' }] },
    column: 'signals',
    value: { sources: [{ name: 'errors', list: 'error_list' }] },
  },
  review: {
    setting: { lenses: [{ lens: 'correctness' }] },
    column: 'review',
    value: { lenses: [{ lens: 'correctness' }] },
  },
  testSubstance: {
    setting: { phpPolicyRules: ['createMock'] },
    column: 'testSubstance',
    value: { phpPolicyRules: ['createMock'] },
  },
  mechanicalChecks: {
    setting: { naming: { tool: 'custom names' } },
    column: 'mechanicalChecks',
    value: { naming: { tool: 'custom names' } },
  },
  states: { setting: { todo: 'open' }, column: 'states', value: { todo: 'open' } },
  tracker: { setting: { kind: 'hub' }, column: 'tracker', value: { kind: 'hub' } },
  trunk: { setting: 'develop', column: 'landingBranch', value: 'develop' },
  worktree: {
    setting: { notes: 'plain git' },
    column: 'worktree',
    value: { notes: 'plain git' },
  },
  workerMcpServers: { setting: ['orch'], column: 'workerMcpServers', value: ['orch'] },
  steps: { setting: { loop: 'on' }, column: 'steps', value: { loop: 'on' } },
  screenUsers: {
    setting: { server: 'starship', tool: 'screen-users' },
    column: 'screenUsers',
    value: { server: 'starship', tool: 'screen-users' },
  },
} satisfies Record<
  keyof typeof PROJECT_SETTING_COLUMNS,
  { setting: unknown; column: keyof HostedProjectColumns; value: unknown }
>

describe('hostedProjectColumns', () => {
  test('maps every settings key onto its hosted column', () => {
    expect(Object.keys(samples).sort()).toEqual(Object.keys(PROJECT_SETTING_COLUMNS).sort())
    for (const key of Object.keys(samples) as Array<keyof typeof samples>) {
      const sample = samples[key]
      const column = PROJECT_SETTING_COLUMNS[key]
      expect(column, key).toBe(sample.column)
      const columns = hostedProjectColumns({ [key]: sample.setting }, 'mapped')
      expect(columns[column], key).toEqual(sample.value)
    }
  })

  test('refuses unknown settings keys as import refuses them', () => {
    expect(() => hostedProjectColumns({ mystery: true, also: 1 }, 'probe')).toThrow(
      'project probe has unmapped settings keys: also, mystery',
    )
  })

  test('ignores local-only settings keys', () => {
    const notImported = Object.fromEntries(
      PROJECT_SETTINGS_NOT_IMPORTED.map(({ key }) => [key, { ignored: true }]),
    )
    expect(hostedProjectColumns(notImported, 'local-only')).toMatchObject({
      keyPrefixes: [],
      managedContext: false,
      requireCleanMain: true,
      landingBranch: null,
    })
  })

  test('defaults managedContext off and requireCleanMain on', () => {
    expect(hostedProjectColumns({}, 'defaults')).toMatchObject({
      managedContext: false,
      requireCleanMain: true,
      keyPrefixes: [],
    })
  })

  test('round trips MCP policy and server declarations through separate hosted columns', () => {
    const mcp = {
      probe_tool: 'ping',
      reader_tools: { starship: ['get-task', 'list-tasks'], hosted: ['search'] },
      writer_tools: { starship: ['update-task'] },
      servers: [
        {
          name: 'starship',
          kind: 'http',
          url: 'starship/mcp/url',
          headers: { Authorization: { path: 'starship/mcp/token', scheme: 'Bearer' } },
          sessions: 'project',
        },
      ],
    }
    const columns = hostedProjectColumns({ mcp }, 'round-trip')
    expect(columns.mcpProbeTool).toBe('ping')
    expect(columns.mcpReaderTools).toEqual({
      starship: ['get-task', 'list-tasks'],
      hosted: ['search'],
    })
    expect(columns.mcpWriterTools).toEqual({ starship: ['update-task'] })
    expect(columns.mcpServers).toEqual(mcp.servers)
    expect({
      probe_tool: columns.mcpProbeTool,
      reader_tools: columns.mcpReaderTools,
      writer_tools: columns.mcpWriterTools,
      servers: columns.mcpServers,
    }).toEqual(mcp)
  })

  test('absent MCP settings keep all hosted columns null', () => {
    const columns = hostedProjectColumns({}, 'absent')
    expect(columns.mcpProbeTool).toBeNull()
    expect(columns.mcpReaderTools).toBeNull()
    expect(columns.mcpWriterTools).toBeNull()
    expect(columns.mcpServers).toBeNull()
  })

  test('refuses malformed hosted gate tooling with the project named', () => {
    expect(() => hostedProjectColumns({ gateTooling: ['scripts/check.ts', 1] }, 'probe')).toThrow(
      'project probe settings.gateTooling must be an array of strings',
    )
  })

  test('maps hosted columns back to local project settings', () => {
    const columns = hostedProjectColumns(
      {
        trunk: 'main',
        gateTooling: ['scripts/check.ts', 'scripts/checks/**'],
        managedContext: true,
        requireCleanMain: false,
        mcp: {
          probe_tool: 'ping',
          reader_tools: { orch: ['list'] },
          writer_tools: { orch: ['update'] },
          servers: [
            {
              name: 'fixture',
              kind: 'stdio',
              command: PLATFORM_SLUG,
              args: ['mcp'],
              headers: {},
              sessions: 'all',
            },
          ],
        },
      },
      'round-trip',
    )
    expect(hostedProjectSettings(columns)).toMatchObject({
      trunk: 'main',
      gateTooling: ['scripts/check.ts', 'scripts/checks/**'],
      managedContext: true,
      requireCleanMain: false,
      mcp: {
        probe_tool: 'ping',
        reader_tools: { orch: ['list'] },
        writer_tools: { orch: ['update'] },
        servers: [
          {
            name: 'fixture',
            kind: 'stdio',
            command: PLATFORM_SLUG,
            args: ['mcp'],
            headers: {},
            sessions: 'all',
          },
        ],
      },
    })
  })
})

describe('a key map held to a declared type by satisfies, as the mcp column map is', () => {
  type Declared = { a?: string; b?: string }
  type Held = Record<keyof Declared, string>

  test('a declared key the map lacks, or a map entry the type lacks, is a type error', () => {
    const matching = { a: 'x', b: 'y' } as const satisfies Held
    // @ts-expect-error the declared type has a key the map lacks
    const typeHasExtra = { a: 'x' } as const satisfies Held
    // @ts-expect-error the map has an entry the declared type lacks
    const listHasExtra = { a: 'x', b: 'y', extra: 'z' } as const satisfies Held
    expect([matching, typeHasExtra, listHasExtra]).toHaveLength(3)
  })
})
