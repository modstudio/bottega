import { describe, expect, test } from 'bun:test'
import {
  CONFIG_PLAIN_TYPES,
  configResolutionOrder,
  configVariable,
  configVariableCollision,
  parseConfigPath,
  resolveConfigCandidate,
  validateConfigValue,
} from './core.ts'

test('config paths generate their only variable name', () => {
  expect(parseConfigPath('stopal/mcp/token')).toEqual(['stopal', 'mcp', 'token'])
  expect(configVariable('stopal/mcp/token')).toBe('STOPAL_MCP_TOKEN')
  expect(configVariable('hetzner/token')).toBe('HETZNER_TOKEN')
  expect(() => parseConfigPath('Stopal/token')).toThrow()
})

test('variable collisions name the existing reachable path', () => {
  expect(configVariableCollision('a/b/c', [{ path: 'a-b/c', variable: 'A_B_C' }])).toEqual({
    path: 'a-b/c',
    variable: 'A_B_C',
  })
  expect(
    configVariableCollision('a/b/c', [{ path: 'other/token', variable: 'OTHER_TOKEN' }]),
  ).toBeNull()
})

test('resolution follows the existing credential scope order', () => {
  expect(configResolutionOrder('project')).toEqual([
    'personal-project',
    'personal-space',
    'personal-account',
    'shared-project',
    'shared-space',
  ])
  expect(configResolutionOrder(null)).toEqual([
    'personal-space',
    'personal-account',
    'shared-space',
  ])
  const candidates = configResolutionOrder('project').map((scope) => ({ scope, value: scope }))
  for (let index = 0; index < candidates.length; index++)
    expect(resolveConfigCandidate(candidates.slice(index), 'project')?.value).toBe(
      candidates[index]?.value,
    )
})

describe('plain config type validation', () => {
  const cases: Record<(typeof CONFIG_PLAIN_TYPES)[number], [string, string]> = {
    url: ['https://example.test/path', 'not a url'],
    username: ['user-name', 'two words'],
    email: ['user@example.test', 'user-at-example'],
    text: ['anything at all', ''],
    integer: ['-12', '1.5'],
    boolean: ['true', 'yes'],
  }
  for (const type of CONFIG_PLAIN_TYPES)
    test(type, () => {
      const [valid, invalid] = cases[type]
      expect(validateConfigValue(type, valid)).toBeTrue()
      expect(validateConfigValue(type, invalid)).toBeFalse()
    })
})
