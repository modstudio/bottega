import { expect, test } from 'bun:test'
import {
  hookAssetDeclarationFindings,
  hookAssetFacts,
  hookRuntimeOpenFindings,
  runtimeAssetCallFindings,
} from './check-runtime-assets.ts'

test('every production hook has exactly one declaration with its checkout mode', () => {
  expect(hookAssetDeclarationFindings(hookAssetFacts())).toEqual([])
})

test('refuses a new assetPath that a release does not ship', () => {
  expect(
    runtimeAssetCallFindings(
      "const helper = assetPath('shared', 'new-helper.py')\n",
      'shared/example.ts',
    ),
  ).toEqual([{ path: 'shared/example.ts', line: 1, asset: 'shared/new-helper.py' }])
})

test('accepts declared runtime and documented checkout-only assets', () => {
  expect(
    runtimeAssetCallFindings(
      "assetPath('shared', 'store-write-lock.c')\nassetPath('orchestrator', 'node_modules', '.bin', 'codex-acp')\n",
      'shared/example.ts',
    ),
  ).toEqual([])
})

test('refuses an install-root resolver in a non-allowlisted production file', () => {
  expect(
    runtimeAssetCallFindings(
      'const root = resolveInstallRoot(import.meta.dir, env)\n',
      'orchestrator/src/release/example.ts',
    ),
  ).toEqual([{ path: 'orchestrator/src/release/example.ts', line: 1, asset: '<install-root>' }])
})

test('accepts install-root access in a caller allowlisted with a reason', () => {
  expect(runtimeAssetCallFindings('const root = installRoot()\n', 'hub/src/db.ts')).toEqual([])
})

test('accepts calls inside the install-root definitions module', () => {
  expect(
    runtimeAssetCallFindings(
      'return resolveInstallRoot(import.meta.dir, process.env)\n',
      'shared/install-root.ts',
    ),
  ).toEqual([])
})

test('refuses an unshipped repo-relative file opened by a production hook', () => {
  expect(
    hookRuntimeOpenFindings(
      "TABLE = Path(__file__).resolve().parents[2] / 'shared' / 'new-table.json'\n",
      'orchestrator/hooks/example.py',
    ),
  ).toEqual([
    {
      path: 'orchestrator/hooks/example.py',
      line: 1,
      asset: 'shared/new-table.json',
    },
  ])
})

test('refuses an undeclared production hook file', () => {
  expect(
    hookAssetDeclarationFindings([{ path: 'orchestrator/hooks/stray.py', executable: false }]),
  ).toEqual([
    {
      path: 'orchestrator/hooks/stray.py',
      line: 1,
      asset: '<undeclared hook>',
    },
  ])
})

test('refuses a declared hook whose executable bit differs from its mode', () => {
  expect(
    hookAssetDeclarationFindings([
      { path: 'orchestrator/hooks/orch-heartbeat.sh', executable: false },
    ]),
  ).toEqual([
    {
      path: 'orchestrator/hooks/orch-heartbeat.sh',
      line: 1,
      asset: '<mode 755 disagrees with checkout executable bit>',
    },
  ])
})
