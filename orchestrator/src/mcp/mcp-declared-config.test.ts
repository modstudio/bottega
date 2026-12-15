import { expect, test } from 'bun:test'
import type { McpServerDeclaration } from '../../../shared/mcp-server-resolver.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { type Project, upsertProject } from '../project/projects.ts'
import { resolveDeclaredMcpConfig } from './mcp-declared-config.ts'

const DECLARED_PROJECT = 'declared-config-fixture-project'

const projectWith = (declaration: McpServerDeclaration, name = DECLARED_PROJECT): Project => {
  const project = {
    name,
    path: '/fixture-project',
    settings: { mcp: { servers: [declaration] } },
  } as Project
  upsertProject({
    recordId: newRecordId(),
    name: project.name,
    path: project.path,
    settings: project.settings,
  })
  return project
}

test('maps a resolved declared HTTP server to an already-resolved config', async () => {
  const project = projectWith({
    name: 'fixture-server',
    kind: 'http',
    url: 'fixture/url',
    headers: { Authorization: { path: 'fixture/header', scheme: 'Bearer' } },
    sessions: 'project',
  })
  const result = await resolveDeclaredMcpConfig(project, 'fixture-server', async () => ({
    kind: 'resolved',
    project: project.name,
    launch: {
      kind: 'http',
      url: 'https://fixture.invalid/mcp',
      headers: { Authorization: 'Bearer fixture-value' },
      secretPaths: ['fixture/header'],
    },
  }))

  expect(result.kind).toBe('declared')
  expect(result.kind === 'declared' && result.config.url).toBe('https://fixture.invalid/mcp')
  expect(
    result.kind === 'declared' && result.config.headers?.Authorization === 'Bearer fixture-value',
  ).toBe(true)
})

test('maps a resolved declared stdio server and its environment', async () => {
  const project = projectWith({
    name: 'fixture-server',
    kind: 'stdio',
    command: 'fixture-command',
    args: ['serve'],
    env: { FIXTURE_KEY: { path: 'fixture/key' } },
    headers: {},
    sessions: 'project',
  })
  const result = await resolveDeclaredMcpConfig(project, 'fixture-server', async () => ({
    kind: 'resolved',
    project: project.name,
    launch: {
      kind: 'stdio',
      command: 'fixture-command',
      args: ['serve'],
      env: { FIXTURE_KEY: 'fixture-value' },
    },
  }))

  expect(result.kind === 'declared' && result.config.command).toBe('fixture-command')
  expect(result.kind === 'declared' && result.config.env?.FIXTURE_KEY === 'fixture-value').toBe(
    true,
  )
})

test('passes through a declared server resolution refusal', async () => {
  const project = projectWith({
    name: 'fixture-server',
    kind: 'http',
    url: 'fixture/url',
    headers: {},
    sessions: 'project',
  })
  const result = await resolveDeclaredMcpConfig(project, 'fixture-server', async () => ({
    kind: 'refused',
    message: 'config fixture/url is missing',
    path: 'fixture/url',
  }))

  expect(result).toEqual({ kind: 'refused', message: 'config fixture/url is missing' })
})

test('does not call the resolver for an undeclared server', async () => {
  let calls = 0
  const project = projectWith(
    {
      name: 'other-server',
      kind: 'http',
      url: 'fixture/url',
      headers: {},
      sessions: 'project',
    },
    'undeclared-config-fixture-project',
  )
  const result = await resolveDeclaredMcpConfig(project, 'fixture-server', async () => {
    calls += 1
    return { kind: 'refused', message: 'must not resolve' }
  })

  expect(result).toEqual({ kind: 'undeclared' })
  expect(calls).toBe(0)
})
