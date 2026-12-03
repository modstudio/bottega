import { expect, test } from 'bun:test'
import { githubTokenEnvironment } from './github-token.ts'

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
