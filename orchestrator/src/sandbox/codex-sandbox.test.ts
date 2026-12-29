import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { codexPermissionArgs, codexWritableRoots, decideCodexSandbox } from './codex-sandbox.ts'

describe('Codex sandbox decision', () => {
  test('workspace-write never opens network access for Docker', () => {
    expect(decideCodexSandbox()).toEqual({
      sandbox: 'workspace-write',
      workspaceWriteNetworkAccess: false,
    })
  })
})

test('native writable roots include temporary directories once', () => {
  expect(
    codexWritableRoots('workspace-write', '/run/tree', ['/run/scratch'], '/private/tmp'),
  ).toEqual(['/run/tree', '/run/scratch', '/tmp', '/private/tmp'])
  expect(codexWritableRoots('workspace-write', '/run/tree', ['/tmp'], '/tmp')).toEqual([
    '/run/tree',
    '/tmp',
  ])
  expect(codexWritableRoots('read-only', '/run/tree', [], '/tmp')).toBeNull()
  expect(codexWritableRoots('danger-full-access', '/run/tree', [], '/tmp')).toBeNull()
})

const codex = Bun.which('codex')
test.skipIf(!codex)(
  'codex sandbox denies fixture secrets while preserving nested writable roots',
  () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'codex-permissions-')))
    try {
      const cwd = join(root, 'workspace')
      const privateDir = join(root, 'private')
      const extra = join(privateDir, 'extra')
      const home = join(root, 'home')
      for (const path of [cwd, extra, home]) mkdirSync(path, { recursive: true })
      const secret = join(privateDir, 'café "token"')
      const nestedSecret = join(cwd, 'nested-token')
      for (const path of [secret, nestedSecret]) writeFileSync(path, 'fixture')
      const args = codexPermissionArgs({
        profileName: PLATFORM_SLUG,
        sandbox: 'workspace-write',
        writableRoots: [extra],
        denyRead: [privateDir, secret, nestedSecret],
        networkEnabled: false,
        excludeTempWrites: true,
      })
      const result = Bun.spawnSync(
        [
          codex!,
          'sandbox',
          '-P',
          PLATFORM_SLUG,
          ...args,
          '--',
          '/bin/sh',
          '-ec',
          'if cat "$1" >/dev/null 2>&1 || cat "$2" >/dev/null 2>&1; then exit 9; fi; ' +
            'echo fixture > workspace-write; echo fixture > "$3/extra-write"',
          'probe',
          secret,
          nestedSecret,
          extra,
        ],
        { cwd, env: { HOME: home, CODEX_HOME: home, PATH: '/usr/bin:/bin', TMPDIR: root } },
      )
      expect(result.stderr.toString()).not.toContain('sandbox_apply: Operation not permitted')
      expect(result.exitCode).toBe(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)
