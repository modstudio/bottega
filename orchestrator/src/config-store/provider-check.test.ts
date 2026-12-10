import { expect, test } from 'bun:test'
import { declaredConfigCheck, runDeclaredConfigCheck } from './provider-check.ts'

test('declares provider checks and classifies bounded responses without exposing values', async () => {
  expect(declaredConfigCheck('github/token')).toEqual({
    url: 'https://api.github.com/user',
    authorization: true,
  })
  expect(declaredConfigCheck('hetzner/token')?.url).toContain('/v1/servers?per_page=1')
  expect(declaredConfigCheck('fixture/api-key', 'https://models.example/v1')?.url).toBe(
    'https://models.example/v1/models',
  )
  expect(declaredConfigCheck('fixture/team/api-key', 'https://models.example/v1')).toBeNull()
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
