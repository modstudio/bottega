import { expect, test } from 'bun:test'
import type { Project } from '../project/projects.ts'
import { workerGrantedDeclaredServers } from '../project/projects.ts'
import { mcpHeadersCommand } from './mcp-commands.ts'
import { mcpConnectCommand } from './mcp-connect.ts'
import { assertWorkerMcpServerAccess, authorizedMcpPolicyTree } from './mcp-worker-access.ts'

const server = (name: string) => ({
  name,
  kind: 'http' as const,
  url: `${name}/mcp/url`,
  headers: {},
  sessions: 'project' as const,
})

const project = (name: string): Project =>
  ({ name, path: `/projects/${name}`, settings: { mcp: { servers: [server(name)] } } }) as Project

test('a worker cannot resolve another project server through headers or connect', async () => {
  const run = { id: 'run-a', number: 41, project: 'alpha', tree: '/trees/alpha' }
  const register = [project('alpha'), project('beta')]
  const assert = (name: string) =>
    assertWorkerMcpServerAccess(name, {
      environment: { BOTTEGA_RUN_ID: run.id },
      run: () => run,
      project: (candidate) => register.find(({ name }) => name === candidate) ?? null,
      register: () => register,
    })
  expect(() => assert('beta')).toThrow(
    'MCP server "beta" is not granted to worker run 41; granted servers: alpha',
  )

  let resolved = false
  await expect(
    mcpHeadersCommand(
      'beta',
      { log: () => {} },
      {
        resolve: async (name) => {
          assert(name)
          resolved = true
          throw new Error('must not resolve')
        },
      },
    ),
  ).rejects.toThrow('not granted to worker run 41')
  expect(resolved).toBe(false)

  const errors: string[] = []
  await mcpConnectCommand(
    'beta',
    {},
    {
      assertServerAccess: assert,
      resolveTarget: async () => {
        resolved = true
        throw new Error('must not resolve')
      },
      error: (line) => errors.push(line),
      setExitCode: () => {},
    },
  )
  expect(errors).toHaveLength(1)
  expect(errors[0]).toContain('not granted to worker run 41')
  expect(resolved).toBe(false)
})

test('a project without declarations receives no declared worker grants', () => {
  const alpha = { name: 'alpha', path: '/projects/alpha', settings: {} } as Project
  const shared = project('shared')
  shared.settings.mcp!.servers![0]!.sessions = 'all'
  expect(workerGrantedDeclaredServers(alpha, [alpha, shared])).toEqual([])
})

test('policy trees belong to the calling run in a worker and to the project otherwise', () => {
  const paths: Record<string, string> = {
    '/alias/alpha': '/trees/alpha',
    '/trees/alpha': '/trees/alpha',
    '/trees/beta': '/trees/beta',
  }
  const realpath = (path: string) => paths[path] ?? path
  const run = { id: 'run-a', number: 41, project: 'alpha', tree: '/trees/alpha' }
  expect(
    authorizedMcpPolicyTree('/alias/alpha', 'alpha', {
      environment: { BOTTEGA_RUN_ID: run.id },
      run: () => run,
      realpath,
    }),
  ).toBe('/trees/alpha')
  expect(() =>
    authorizedMcpPolicyTree('/trees/beta', 'alpha', {
      environment: { BOTTEGA_RUN_ID: run.id },
      run: () => run,
      realpath,
    }),
  ).toThrow('is not the recorded worktree of worker run 41')
  expect(
    authorizedMcpPolicyTree('/alias/alpha', 'alpha', {
      environment: {},
      projectTrees: () => ['/trees/alpha'],
      realpath,
    }),
  ).toBe('/trees/alpha')
})
