import { expect, test } from 'bun:test'
import { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { registerConfigValueCommands } from './config-values.ts'

const project = { id: 'project-id', spaceId: 'space-id' }
const row = {
  id: 'row-id',
  path: 'fixture/url',
  variable: 'FIXTURE_URL',
  type: 'url' as const,
  mode: 'default',
  environment: 'local',
  scope: 'user' as const,
  projectId: 'project-id',
  reachSpaceIds: null,
  plainValue: 'https://example.test',
  dekId: null,
  hint: null,
  rowVersion: 1,
  updatedAt: new Date(0).toISOString(),
  ownerSpaceId: 'space-id',
}

function fixture() {
  const calls: string[] = []
  const output: string[] = []
  const store = {
    setConfig: async () => {
      calls.push('set')
      return row
    },
    getConfig: async () => {
      calls.push('get')
      return row
    },
    listConfig: async () => {
      calls.push('list')
      return [row]
    },
    deleteConfig: async () => void calls.push('delete'),
    runWithConfig: async (
      _paths: unknown,
      _project: unknown,
      run: (values: Record<string, string>) => Promise<number>,
    ) => {
      calls.push('run')
      return run({ FIXTURE_URL: 'https://example.test' })
    },
    checkConfig: async () => {
      calls.push('check')
      return [{ path: 'fixture/url', status: 'ok' as const }]
    },
  }
  const ports = {
    store: () => store,
    project: async () => project,
    reach: async () => null,
    stdin: async () => 'https://example.test',
    stdinIsTTY: () => false,
    environment: { PATH: '/bin' },
    run: async (_argv: readonly string[], env: Record<string, string | undefined>) => {
      expect(env).toEqual({ PATH: '/bin', FIXTURE_URL: 'https://example.test' })
      return 0
    },
    present: (value: string) => output.push(value),
  }
  return { calls, output, ports }
}

async function invoke(argv: string[], state: ReturnType<typeof fixture>) {
  const program = new Command().exitOverride().enablePositionalOptions()
  registerConfigValueCommands(program, state.ports as never)
  await program.parseAsync(['bun', PLATFORM_SLUG, ...argv])
}

test('every config verb delegates to the factory service and secrets cannot travel on set argv', async () => {
  const state = fixture()
  await invoke(['config', 'set', 'fixture/url', '--type', 'url'], state)
  await invoke(['config', 'get', 'fixture/url'], state)
  await invoke(['config', 'list'], state)
  await invoke(['config', 'delete', 'fixture/url'], state)
  await invoke(['config', 'run', '--path', 'fixture/url', '--', 'fixture-command'], state)
  await invoke(['config', 'check'], state)
  expect(state.calls).toEqual(['set', 'get', 'list', 'list', 'delete', 'run', 'check'])
  expect(state.output.join('\n')).not.toContain('fixture-secret')
  await expect(
    invoke(['config', 'set', 'fixture/token', 'fixture-secret', '--type', 'token'], fixture()),
  ).rejects.toThrow()
})

test('an empty config listing names what was searched', async () => {
  const state = fixture()
  const original = state.ports.store()
  state.ports.store = () => ({ ...original, listConfig: async () => [] }) as never
  await invoke(['config', 'list', '--project', 'fixture'], state)
  expect(state.output[0]).toContain(
    'searched project fixture, space space-id, personal and shared scopes',
  )
})

test('config set refuses a terminal before reading stdin', async () => {
  const state = fixture()
  let read = false
  state.ports.stdinIsTTY = () => true
  state.ports.stdin = async () => {
    read = true
    return 'https://example.test'
  }
  await expect(invoke(['config', 'set', 'fixture/url', '--type', 'url'], state)).rejects.toThrow(
    'config value must be provided on stdin',
  )
  expect(read).toBeFalse()
  expect(state.calls).toEqual([])
})

test('config delete matches the complete set address and refuses duplicate candidates', async () => {
  const state = fixture()
  const deleted: string[] = []
  const candidates = [
    row,
    { ...row, id: 'wrong-mode', mode: 'live' as const },
    { ...row, id: 'wrong-environment', environment: 'remote' },
    { ...row, id: 'wrong-project', projectId: 'other-project' },
    { ...row, id: 'wrong-space', ownerSpaceId: 'other-space' },
    { ...row, id: 'wrong-scope', scope: 'space' as const },
  ]
  const original = state.ports.store()
  state.ports.store = () =>
    ({
      ...original,
      listConfig: async () => candidates,
      deleteConfig: async (selected: typeof row) => void deleted.push(selected.id),
    }) as never
  await invoke(['config', 'delete', 'fixture/url'], state)
  expect(deleted).toEqual(['row-id'])

  state.ports.store = () =>
    ({
      ...original,
      listConfig: async () => [row, { ...row, id: 'duplicate-row' }],
    }) as never
  await expect(invoke(['config', 'delete', 'fixture/url'], state)).rejects.toThrow(
    /row-id \(space space-id\).*duplicate-row \(space space-id\)/,
  )
})
