import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { isPathAtOrBelow } from '../artifact-paths.ts'
import { startAskHttpEndpoint } from '../ask/ask.ts'
import { runHarnessStateDir, runWorkerHomeDir } from '../run-owned-paths.ts'
import type { Worktree } from '../worktree/worktree-types.ts'
import {
  bindContract,
  checkpointContainment,
  confinementRoots,
  prepareCheckpoint,
  runRoots,
} from './run-acp-writer.ts'
import { disposeStartupLoopback } from './startup-loopback.ts'

// Codex's own sandbox denies loopback binding, so a review lens running this file there
// skips the real-listener test; CI and the local gate can bind and always run it.
const sandboxDeniesLoopbackBinding = await (async () => {
  try {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response(),
    })
    await server.stop(true)
    return false
  } catch (error) {
    // Only a sandbox's denial skips the test; any other failure must stay visible.
    const code = (error as { code?: unknown }).code
    if (code === 'EADDRINUSE' || code === 'EPERM' || code === 'EACCES') return true
    throw error
  }
})()

const tree: Worktree = {
  path: resolve('..'),
  branch: 'DEV-1530-test',
  base: 'base',
  repoRoot: resolve('..'),
}

test('writing ACP pure decisions expose only worker-owned writes and host checkpoint facts', () => {
  const runtimeDir = '/runs/sandbox-root'
  expect(runRoots(tree, true, true, '/run/scratch', runtimeDir)).toEqual([
    tree.path,
    '/run/scratch',
    '/runs/sandbox-root/harness',
  ])
  expect(checkpointContainment('/repo/.git/worktrees/run', true, runtimeDir)).toEqual({
    gitDir: '/repo/.git/worktrees/run',
    hooksDir: '/runs/sandbox-root/checkpoint-hooks',
    disableHooks: true,
  })
  expect(bindContract('contract', true)).toContain(
    'The orchestrator checkpoints and commits this run from the host.',
  )
  expect(bindContract('contract', true)).toContain('Do not run git commands that write.')
})

test('writing ACP grants exclude host hooks and the run-scoped worker home', () => {
  const runtimeDir = '/runs/sandbox-root'
  const grantedRoots = runRoots(tree, true, true, '/run/scratch', runtimeDir)
  const containment = checkpointContainment('/repo/.git/worktrees/run', true, runtimeDir)

  expect(containment.hooksDir).not.toBeNull()
  for (const grantedRoot of grantedRoots) {
    expect(isPathAtOrBelow(containment.hooksDir!, grantedRoot)).toBe(false)
    expect(isPathAtOrBelow(runWorkerHomeDir(runtimeDir), grantedRoot)).toBe(false)
  }
})

test('trusted writers keep their shared git roots and ordinary checkpoints', () => {
  expect(checkpointContainment(null, false, '/run/private')).toEqual({
    gitDir: null,
    hooksDir: null,
    disableHooks: false,
  })
})

test('writing ACP provisioning creates its private harness root before launch', () => {
  const root = mkdtempSync(join(tmpdir(), 'writing-acp-provision-'))
  const runtimeDir = join(root, 'runtime')
  const harnessDir = runHarnessStateDir(runtimeDir)
  try {
    expect(existsSync(harnessDir)).toBe(false)
    prepareCheckpoint(null, true, runtimeDir)
    expect(existsSync(harnessDir)).toBe(true)
    expect(statSync(harnessDir).mode & 0o777).toBe(0o700)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('recorded confinement exposes sandbox roots and leaves host workers unproved', () => {
  expect(
    confinementRoots(
      { filesystem: { allowWrite: ['/run/tree'] } },
      'grok',
      '/run/tree',
      [],
      '/tmp',
      'workspace-write',
    ),
  ).toEqual(['/run/tree'])
  expect(confinementRoots(null, 'grok', '/run/tree', [], '/tmp', 'workspace-write')).toBeNull()
  expect(
    confinementRoots(null, 'codex', '/run/tree', ['/run/scratch'], '/tmp', 'workspace-write'),
  ).toEqual(['/run/tree', '/run/scratch', '/tmp'])
})

test.skipIf(sandboxDeniesLoopbackBinding)(
  'a startup failure after creating the writing ACP ask endpoint closes its listener',
  async () => {
    const endpoint = startAskHttpEndpoint('missing-run', 'token')
    expect((await fetch(endpoint.url)).status).toBe(401)

    await disposeStartupLoopback(endpoint, false)

    await expect(fetch(endpoint.url)).rejects.toThrow()
  },
)
