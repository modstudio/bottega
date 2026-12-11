import { expect, test } from 'bun:test'
import type { ProjectConfigTarget as ProjectCredentialTarget } from '../config-store/runtime.ts'
import type { GitHubCredentialResolver as OptionalCredentialResolver } from './github-token.ts'
import { githubTokenEnvironment, githubTokenEnvironmentForRepository } from './github-token.ts'

const project = (name: string, recordId: string | null): ProjectCredentialTarget => ({
  name,
  recordId,
  settings: {},
})

test('owner token wins, general token falls back, and absence leaves GH_TOKEN unset', async () => {
  const cases = [
    { values: { 'github/acme/token': 'owner', 'github/token': 'general' }, expected: 'owner' },
    { values: { 'github/token': 'general' }, expected: 'general' },
    { values: {}, expected: undefined },
  ] as const
  for (const { values, expected } of cases) {
    const environment = await githubTokenEnvironment('Acme', null, async (identity) => {
      const path = [identity.provider, identity.name, identity.type].filter(Boolean).join('/')
      const value = values[path as keyof typeof values]
      return value ? { state: 'resolved', value } : { state: 'absent' }
    })
    expect(environment.GH_TOKEN).toBe(expected)
  }
})

test('a non-absent owner-token failure refuses without falling back', async () => {
  let calls = 0
  await expect(
    githubTokenEnvironment('acme', null, async () => {
      calls += 1
      throw new Error('credential service unavailable')
    }),
  ).rejects.toThrow('credential service unavailable')
  expect(calls).toBe(1)
})

test('the same owner resolves separately for two projects', async () => {
  const calls: string[] = []
  const resolve: OptionalCredentialResolver = async (_identity, target) => {
    calls.push(target?.recordId ?? 'none')
    return { state: 'resolved' as const, value: `token-${target?.recordId}` }
  }

  await expect(
    githubTokenEnvironment('acme', project('one', 'project-1'), resolve),
  ).resolves.toEqual({ GH_TOKEN: 'token-project-1' })
  await expect(
    githubTokenEnvironment('acme', project('two', 'project-2'), resolve),
  ).resolves.toEqual({ GH_TOKEN: 'token-project-2' })
  expect(calls).toEqual(['project-1', 'project-2'])
})

test('the same owner resolves separately for two projects without record ids', async () => {
  const resolve: OptionalCredentialResolver = async (_identity, target) => ({
    state: 'resolved',
    value: `token-${target?.name}`,
  })

  await expect(githubTokenEnvironment('acme', project('one', null), resolve)).resolves.toEqual({
    GH_TOKEN: 'token-one',
  })
  await expect(githubTokenEnvironment('acme', project('two', null), resolve)).resolves.toEqual({
    GH_TOKEN: 'token-two',
  })
})

test('repository origins derive a normalized owner token without spawning', async () => {
  for (const remote of [
    'https://github.com/MixedOwner/example.git',
    'git@github.com:MixedOwner/example.git',
  ]) {
    const identities: string[] = []
    const environment = await githubTokenEnvironmentForRepository(
      '/fixture/repository',
      null,
      () => ({ exitCode: 0, stdout: remote }),
      async (identity) => {
        identities.push([identity.provider, identity.name, identity.type].filter(Boolean).join('/'))
        return { state: 'resolved', value: 'owner-token' }
      },
    )
    expect(environment).toEqual({ GH_TOKEN: 'owner-token' })
    expect(identities).toEqual(['github/mixedowner/token'])
  }
})

test('repository origins without a GitHub owner leave GH_TOKEN unset', async () => {
  const resolve: OptionalCredentialResolver = async () => {
    throw new Error('resolver must not be called')
  }
  await expect(
    githubTokenEnvironmentForRepository(
      '/fixture/repository',
      null,
      () => ({ exitCode: 0, stdout: 'ssh://git@gitlab.example/acme/repository.git' }),
      resolve,
    ),
  ).resolves.toEqual({})
  await expect(
    githubTokenEnvironmentForRepository(
      '/fixture/repository',
      null,
      () => ({ exitCode: 1, stdout: '' }),
      resolve,
    ),
  ).resolves.toEqual({})
})
