import { expect, test } from 'bun:test'
import { CALLER_HEADER_NAME } from '../../../shared/record-caller.ts'
import {
  RECORD_SPACE_HEADER_NAME,
  recordRequestCount,
} from '../../../shared/record-request-headers.ts'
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
  const requestCountBefore = recordRequestCount()
  const refused = await runDeclaredConfigCheck({
    path: 'github/token',
    value: 'fixture-secret',
    transport: async (_url, init) => {
      const headers = new Headers(init.headers)
      expect(headers.get('authorization')).toBe('Bearer fixture-secret')
      expect(headers.has(CALLER_HEADER_NAME)).toBeFalse()
      expect(headers.has(RECORD_SPACE_HEADER_NAME)).toBeFalse()
      return new Response(null, { status: 401 })
    },
  })
  expect(recordRequestCount()).toBe(requestCountBefore)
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

test('an OpenAI-compatible check refuses a non-https sibling without calling transport', async () => {
  let calls = 0
  const result = await runDeclaredConfigCheck({
    path: 'fixture/api-key',
    value: 'fixture-secret',
    siblingUrl: 'http://models.example/v1',
    transport: async () => {
      calls += 1
      return new Response(null, { status: 200 })
    },
  })
  expect(calls).toBe(0)
  expect(result).toEqual({
    path: 'fixture/api-key',
    status: 'unchecked',
    reason: 'sibling url must use https',
  })
})
