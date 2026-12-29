import { describe, expect, test } from 'bun:test'
import { BUILTIN_AGENTS } from '../agent/agents.ts'
import { job } from '../jobs/jobs.ts'
import type { Project } from '../project/projects.ts'
import { workerDenyReadPaths } from '../sandbox/worker-deny-read-paths.ts'
import { selectAgentForTransport } from '../transport/transport.ts'
import { decideRunLaunch, type RunLaunchFacts, runTransportPin } from './run-launch.ts'
import { prepareRunTransport, runCodexAcpRefusal } from './run-transport-preflight.ts'

const baseFacts: RunLaunchFacts = {
  source: 'pick',
  agent: 'picked',
  reason: 'routing evidence',
  explicitTransport: false,
  envTransport: false,
}

describe('run launch ruling', () => {
  test('an explicit transport wins over the environment when classifying the pin', () => {
    expect(runTransportPin('cli', 'acp')).toEqual({
      pinnedTransport: 'cli',
      transportPinSource: 'explicit',
    })
  })

  test.each([
    {
      name: 'resume wins over any pick and keeps the requested transport',
      facts: {
        source: 'resume' as const,
        parent: '41',
        turn: 3,
        agent: 'resumed',
        explicitTransport: false,
        envTransport: false,
      },
      expected: {
        agent: 'resumed',
        reason:
          'resumed run 41 (turn 3); repository path retargeting not applied because the turn is already bound to its worktree',
        useRequestedTransport: true,
      },
    },
    {
      name: 'no resume uses the pick and the agent default transport',
      facts: baseFacts,
      expected: { agent: 'picked', reason: 'routing evidence', useRequestedTransport: false },
    },
    {
      name: 'an explicit transport keeps the requested transport',
      facts: { ...baseFacts, explicitTransport: true },
      expected: { agent: 'picked', reason: 'routing evidence', useRequestedTransport: true },
    },
    {
      name: 'an environment override keeps the requested transport',
      facts: { ...baseFacts, envTransport: true },
      expected: { agent: 'picked', reason: 'routing evidence', useRequestedTransport: true },
    },
  ])('$name', ({ facts, expected }) => {
    expect(decideRunLaunch(facts)).toEqual(expected)
  })
})

test.each([
  ['explicit --transport acp', 'acp', undefined],
  ['BOTTEGA_TRANSPORT=acp', undefined, 'acp'],
])('refuses the implicit Codex reader selected by %s', (_label, flag, environment) => {
  const transport = runTransportPin(flag, environment).pinnedTransport!
  const name = selectAgentForTransport(transport)!
  expect(name).toBe('codex')
  const facts = { agent: { name }, transport, readsRepo: true, projectPresent: true }
  const refusal = runCodexAcpRefusal({ ...facts, writesRepo: false })
  expect(refusal).toContain('cannot be denied private reads outside SRT')
  expect(refusal).toContain('--transport cli')
  expect(refusal).toContain('name an agent that ACP runs inside SRT')
  expect(() =>
    prepareRunTransport({
      agent: BUILTIN_AGENTS[name]!,
      transport,
      job: job('understand'),
      project: null,
      firstTurn: true,
    }),
  ).toThrow(refusal!)
  expect(runCodexAcpRefusal({ ...facts, writesRepo: true })).toBeNull()
})

test.each([
  { turn: 'first', firstTurn: true },
  { turn: 'resumed', firstTurn: false },
])(
  'Codex CLI preflight includes mandatory and project denials on the $turn turn',
  ({ firstTurn }) => {
    const project: Project = {
      recordId: '01990000-0000-7000-8000-000000001214',
      name: 'fixture',
      path: '/projects/fixture',
      stack: null,
      canon: true,
      retiredAt: null,
      settings: { secretPaths: ['.env.local'] },
    }
    const permissions = prepareRunTransport({
      agent: { ...BUILTIN_AGENTS.codex!, bin: '/fixture/bin/codex' },
      transport: 'cli',
      job: job('understand'),
      project,
      firstTurn,
    })
    expect(permissions.denyReadPaths).toContain('/projects/fixture/.env.local')
    expect(permissions.denyReadPaths).toEqual(expect.arrayContaining(workerDenyReadPaths(null)))
  },
)
