import { expect, test } from 'bun:test'
import type { BrowserToolsPlanFact } from './browser-tools.ts'
import type { SetupPlan } from './setup-engine.ts'
import { planSetupActions, type SetupAction } from './setup-planner.ts'

test('install verification follows environment migration and machine value changes', () => {
  const plan: SetupPlan = {
    facts: {
      machine: { machineLevel: null, globalUse: 'off' } as SetupPlan['facts']['machine'],
      repositories: [],
    },
    proposals: [],
    registrations: [],
    questions: [],
    notices: [],
    folderSelection: { options: [], defaults: [] },
  }

  expect(
    planSetupActions(plan, {
      'machine:global-use': 'on',
      'machine:level': 'full',
    }).map((action) => action.kind),
  ).toEqual([
    'migrate-environment',
    'set-global-use',
    'set-machine-level',
    'install-verify',
    'publish-ssh-host',
  ])
})

test('declared SSH tunnels plan reconciliation only for declarations or owned residue', () => {
  const base = {
    facts: { machine: { machineLevel: 'full', globalUse: 'off' }, repositories: [] },
    proposals: [],
    registrations: [],
    questions: [],
    notices: [],
    folderSelection: { options: [], defaults: [] },
  } as unknown as SetupPlan
  const tunnel = { alias: 'gx10-stopal', name: 'gx10', socksPort: 1081 }
  const names = { kind: 'read' as const, names: [] }
  const clean = planSetupActions(
    { ...base, sshTunnels: { tunnels: [], residue: false, names } },
    {},
  )
  const install = planSetupActions(
    { ...base, sshTunnels: { tunnels: [tunnel], residue: false, names } },
    {},
  )
  const remove = planSetupActions(
    { ...base, sshTunnels: { tunnels: [], residue: true, names } },
    {},
  )

  expect(clean.some(({ kind }) => kind === 'reconcile-ssh-tunnels')).toBe(false)
  expect(install).toContainEqual({
    kind: 'reconcile-ssh-tunnels',
    tunnels: [tunnel],
    names,
  })
  expect(remove).toContainEqual({
    kind: 'reconcile-ssh-tunnels',
    tunnels: [],
    names,
  })

  const unreadable = { kind: 'unreadable' as const, message: 'offline' }
  expect(
    planSetupActions(
      { ...base, sshTunnels: { tunnels: [tunnel], residue: false, names: unreadable } },
      {},
    ),
  ).toContainEqual({ kind: 'reconcile-ssh-tunnels', tunnels: [tunnel], names: unreadable })
})

test('accepted declared-agent actions register before probing', () => {
  const plan = {
    facts: { machine: { globalUse: null }, repositories: [] },
    proposals: [],
    registrations: [],
    questions: [],
    notices: [],
    folderSelection: { options: [], defaults: [] },
    agentDeclarations: {
      registrations: [{ name: 'new', mutation: { harness: 'codex' } }],
      disablements: [],
      existingProbeNames: ['existing'],
      projectPath: '/project',
      spaceSlug: 'team',
    },
  } as unknown as SetupPlan

  expect(
    planSetupActions(plan, {
      'register-agents': 'register',
      'probe-agents': 'probe',
    }).slice(-3, -1),
  ).toEqual([
    expect.objectContaining({ kind: 'register-agents' }),
    { kind: 'probe-agents', names: ['existing', 'new'], projectPath: '/project' },
  ])
})

test('accepted space disablement becomes one action', () => {
  const plan = {
    facts: { machine: { globalUse: null }, repositories: [] },
    proposals: [],
    registrations: [],
    questions: [],
    notices: [],
    folderSelection: { options: [], defaults: [] },
    agentDeclarations: {
      registrations: [],
      disablements: [{ name: 'grok', reason: 'subscription ended' }],
      existingProbeNames: [],
      projectPath: null,
      spaceSlug: 'team',
    },
  } as unknown as SetupPlan

  expect(planSetupActions(plan, { 'apply-space-disabled': 'apply' })).toContainEqual({
    kind: 'disable-agents',
    agents: [{ name: 'grok', reason: 'subscription ended' }],
  })
})

test('browser-tools facts map to setup actions only when reconciliation is needed', () => {
  const browserTools: BrowserToolsPlanFact = {
    enabled: true,
    node: { state: 'ok', version: '20.18.0' },
    chromium: 'installed',
    libraries: { state: 'ok', missing: 0 },
    sandboxRestricted: false,
    mcp: 'registered',
    mcpDetail: null,
    registrationOwned: true,
    claudeBin: '/bin/claude',
  }
  const rows: Array<{
    name: string
    fact: BrowserToolsPlanFact
    expected: SetupAction | null
  }> = [
    {
      name: 'off and clean',
      fact: { ...browserTools, enabled: false, mcp: 'missing', registrationOwned: false },
      expected: null,
    },
    {
      name: 'off and owned',
      fact: { ...browserTools, enabled: false },
      expected: { kind: 'remove-browser-tools', claudeBin: '/bin/claude' },
    },
    {
      name: 'off and foreign',
      fact: { ...browserTools, enabled: false, mcp: 'foreign', registrationOwned: false },
      expected: null,
    },
    { name: 'on and converged', fact: browserTools, expected: null },
    {
      name: 'on with chromium missing',
      fact: { ...browserTools, chromium: 'missing' },
      expected: {
        kind: 'install-browser-tools',
        claudeBin: '/bin/claude',
        sandboxRestricted: false,
      },
    },
    {
      name: 'on and drifted',
      fact: { ...browserTools, mcp: 'drifted' },
      expected: {
        kind: 'install-browser-tools',
        claudeBin: '/bin/claude',
        sandboxRestricted: false,
      },
    },
    {
      name: 'on with chromium unknown and mcp registered',
      fact: { ...browserTools, chromium: 'unknown' },
      expected: null,
    },
    {
      name: 'on with chromium unknown and mcp missing',
      fact: { ...browserTools, chromium: 'unknown', mcp: 'missing', registrationOwned: false },
      expected: {
        kind: 'install-browser-tools',
        claudeBin: '/bin/claude',
        sandboxRestricted: false,
      },
    },
    {
      name: 'on and foreign',
      fact: { ...browserTools, mcp: 'foreign', registrationOwned: false },
      expected: null,
    },
    {
      name: 'on with node missing',
      fact: { ...browserTools, node: { state: 'missing', version: null } },
      expected: null,
    },
  ]

  for (const row of rows) {
    const plan = {
      facts: { machine: { machineLevel: null, globalUse: 'off' }, repositories: [] },
      proposals: [],
      registrations: [],
      questions: [],
      notices: [],
      folderSelection: { options: [], defaults: [] },
      browserTools: row.fact,
    } as unknown as SetupPlan
    const action =
      planSetupActions(plan, {}).find(
        ({ kind }) => kind === 'install-browser-tools' || kind === 'remove-browser-tools',
      ) ?? null
    expect(action, row.name).toEqual(row.expected)
  }
})
