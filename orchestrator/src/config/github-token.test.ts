import { expect, test } from 'bun:test'
import type { ProjectCredentialTarget } from './credential-service.ts'
import { type GitHubCredentialResolver, githubTokenEnvironment } from './github-token.ts'

const project = (name: string, recordId: string): ProjectCredentialTarget => ({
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
  const resolve: GitHubCredentialResolver = async (_identity, target) => {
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
