import { expect, spyOn, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { withRequestedSpace } from '../../../shared/command-space.ts'
import * as configClientModule from '../../../shared/config-client.ts'
import { ConfigClientError } from '../../../shared/config-client.ts'
import { ConfigValueMissingError } from '../../../shared/config-store-read.ts'
import * as recordSessionModule from '../../../shared/record-session.ts'
import * as projectModule from '../project/projects.ts'
import type { AllConfigCheckScope, AllConfigCheckSpace } from './all-provider-check.ts'
import {
  projectRecordIdentityRefusal,
  runtimeAllConfigCheck,
  runtimeConfigProject,
  runtimeConfigValueText,
  runtimeOptionalConfigValue,
} from './runtime.ts'
import * as serviceModule from './service.ts'

test('all-config runtime builds one no-project scope and one named scope per project', async () => {
  const memberships = [
    { space_id: 'personal-space', slug: 'personal', permission: 'write' },
    { space_id: 'starship-space', slug: 'starship', permission: 'write' },
    { space_id: 'moon-space', slug: 'moon', permission: 'write' },
  ]
  const hosted = {
    whoami: async () => ({
      activeSpaceId: 'personal-space',
      personalSpaceId: 'personal-space',
      memberships,
    }),
  }
  const registered = [
    { name: 'starship', recordId: 'starship-project', settings: { space: 'starship' } },
    { name: 'moon', recordId: 'moon-project', settings: { space: 'moon' } },
  ]
  let observed:
    | {
        projects: Array<string | null>
        loadedProjects: unknown[]
        spaces: readonly unknown[]
      }
    | undefined
  const client = spyOn(configClientModule, 'configClient').mockReturnValue(hosted as never)
  const session = spyOn(recordSessionModule, 'readRecordSessionToken').mockReturnValue('token')
  const register = spyOn(projectModule, 'projects').mockReturnValue(registered as never)
  const store = spyOn(serviceModule, 'createConfigStore').mockReturnValue({
    checkAllConfig: async (
      scopes: readonly AllConfigCheckScope[],
      spaces: readonly AllConfigCheckSpace[],
    ) => {
      observed = {
        projects: scopes.map((scope) => scope.project),
        loadedProjects: await Promise.all(scopes.slice(1).map((scope) => scope.load())),
        spaces,
      }
      return { rows: [], unreachable: [] }
    },
  } as never)
  try {
    await runtimeAllConfigCheck()
    expect(observed).toEqual({
      projects: [null, 'starship', 'moon'],
      loadedProjects: [
        {
          id: 'starship-project',
          spaceId: 'starship-space',
          destinationSpaceId: 'starship-space',
        },
        { id: 'moon-project', spaceId: 'moon-space', destinationSpaceId: 'moon-space' },
      ],
      spaces: [
        { id: 'personal-space', slug: 'personal' },
        { id: 'starship-space', slug: 'starship' },
        { id: 'moon-space', slug: 'moon' },
      ],
    })
  } finally {
    store.mockRestore()
    register.mockRestore()
    session.mockRestore()
    client.mockRestore()
  }
})

test('config project refuses a different requested space and names its owning space', async () => {
  const hosted = {
    whoami: async () => ({
      activeSpaceId: 'moon-space',
      personalSpaceId: null,
      memberships: [
        { space_id: 'starship-space', slug: 'starship', permission: 'write' },
        { space_id: 'moon-space', slug: 'moon', permission: 'write' },
      ],
    }),
  }
  const project = { name: 'fixture', recordId: 'fixture-id', settings: { space: 'starship' } }
  const client = spyOn(configClientModule, 'configClient').mockReturnValue(hosted as never)
  const registered = spyOn(projectModule, 'projectByName').mockReturnValue(project as never)
  try {
    await expect(
      withRequestedSpace(
        'moon',
        () => runtimeConfigProject({ project: 'fixture', space: 'moon' }),
        'project-or-space',
      ),
    ).rejects.toThrow('the owner belongs to space starship; retry with --space starship')
  } finally {
    registered.mockRestore()
    client.mockRestore()
  }
})

test('missing project record identity names the project push remedy', () => {
  expect(projectRecordIdentityRefusal('example')).toContain(`${PLATFORM_SLUG} project push`)
})

test('optional config treats a missing value as absent', async () => {
  await expect(
    runtimeOptionalConfigValue('fixture/path', {}, async () => {
      throw new ConfigValueMissingError('fixture/path')
    }),
  ).resolves.toEqual({ state: 'absent' })
})

test('optional config treats a not-configured client as absent', async () => {
  await expect(
    runtimeOptionalConfigValue('fixture/path', {}, async () => {
      throw new ConfigClientError('not-configured', '/v1/config')
    }),
  ).resolves.toEqual({ state: 'absent' })
})

test('optional config rethrows every other client failure', async () => {
  const failure = new ConfigClientError('unreachable', '/v1/config/values')
  await expect(
    runtimeOptionalConfigValue('fixture/path', {}, async () => {
      throw failure
    }),
  ).rejects.toBe(failure)
})

test('runtime reads pass the caller abort signal into the config client', async () => {
  const controller = new AbortController()
  const failure = new Error('stop before reading the store')
  let observedSignal: AbortSignal | undefined
  const client = spyOn(configClientModule, 'configClient').mockImplementation(
    (_env, _transport, _token, signal) => {
      observedSignal = signal
      throw failure
    },
  )
  try {
    await expect(
      runtimeConfigValueText('fixture/path', { signal: controller.signal }),
    ).rejects.toBe(failure)
    expect(observedSignal).toBe(controller.signal)
  } finally {
    client.mockRestore()
  }
})
