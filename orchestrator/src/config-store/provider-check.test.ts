import { expect, test } from 'bun:test'
import { declaredConfigCheck, runDeclaredConfigCheck } from './provider-check.ts'

test('declares provider checks and classifies bounded responses without exposing values', async () => {
  expect(declaredConfigCheck('github/token')).toEqual({
    url: 'https://api.github.com/user',
    authorization: true,
  })
  expect(declaredConfigCheck('hetzner/token')).toEqual({
    url: 'https://api.hetzner.cloud/v1/servers?per_page=1',
    authorization: true,
  })
  expect(declaredConfigCheck('fixture/api-key')).toEqual({
    siblingPath: 'fixture/url',
    authorization: true,
  })
  expect(declaredConfigCheck('fixture/team/api-key')).toBeNull()
  const refused = await runDeclaredConfigCheck({
    path: 'github/token',
    value: 'fixture-secret',
    transport: async (_url, init) => {
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer fixture-secret')
      return new Response(null, { status: 401 })
    },
  })
  expect(refused).toEqual({ path: 'github/token', status: 'refused', reason: 'HTTP 401' })
  expect(JSON.stringify(refused)).not.toContain('fixture-secret')
})

test('an OpenAI-compatible check builds its URL only after receiving its sibling', async () => {
  const seen: string[] = []
  const result = await runDeclaredConfigCheck({
    path: 'fixture/api-key',
    value: 'fixture-secret',
    siblingUrl: 'https://models.example/v1',
    transport: async (url) => {
      seen.push(url)
      return new Response(null, { status: 200 })
    },
  })
  expect(seen).toEqual(['https://models.example/v1/models'])
  expect(result).toEqual({ path: 'fixture/api-key', status: 'ok' })
})
