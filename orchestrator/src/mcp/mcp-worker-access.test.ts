import { expect, test } from 'bun:test'
import type { Project } from '../project/projects.ts'
import { workerGrantedDeclaredServers } from '../project/projects.ts'
import {
  assertWorkerMcpConnectPolicy,
  assertWorkerMcpServerAccess,
  authorizedMcpPolicyTree,
} from './mcp-worker-access.ts'

const server = (name: string) => ({
  name,
  kind: 'http' as const,
  url: `${name}/mcp/url`,
  headers: {},
  sessions: 'project' as const,
})

const project = (name: string): Project =>
  ({ name, path: `/projects/${name}`, settings: { mcp: { servers: [server(name)] } } }) as Project

test('a worker cannot resolve another project server', () => {
  const run = {
    id: 'run-a',
    number: 41,
    project: 'alpha',
    tree: '/trees/alpha',
    job: 'review-lens',
    branch: null,
    minted_branch: null,
  }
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
})

test('worker connect policy cannot exceed the recorded job', () => {
  const worker = (job: string) => ({
    id: 'run-a',
    number: 41,
    project: 'alpha',
    tree: '/trees/alpha',
    job,
    branch: job === 'implement' ? 'DEV-2845-worker' : null,
    minted_branch: null,
  })
  const dependencies = (job: string) => ({
    environment: { BOTTEGA_RUN_ID: 'run-a' },
    run: () => worker(job),
  })
  expect(() => assertWorkerMcpConnectPolicy(null, undefined, dependencies('review-lens'))).toThrow(
    'worker MCP connect requires --policy',
  )
  expect(() =>
    assertWorkerMcpConnectPolicy('writer', '/trees/alpha', dependencies('review-lens')),
  ).toThrow('does not write the repository and may not use --policy writer')
  expect(() =>
    assertWorkerMcpConnectPolicy('reader', undefined, dependencies('implement')),
  ).toThrow("pass --tree <this run's recorded worktree>")
  expect(
    assertWorkerMcpConnectPolicy('writer', '/trees/alpha', dependencies('implement'))?.number,
  ).toBe(41)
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
  const run = {
    id: 'run-a',
    number: 41,
    project: 'alpha',
    tree: '/trees/alpha',
    job: 'review-lens',
    branch: null,
    minted_branch: null,
  }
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
