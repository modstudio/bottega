import { describe, expect, test } from 'bun:test'
import {
  assertConfigTypeFitsPath,
  CONFIG_PLAIN_TYPES,
  configResolutionOrder,
  configResolutionScope,
  configVariable,
  configVariableCollision,
  isReservedConfigVariable,
  parseConfigPath,
  resolveConfigCandidate,
  validateConfigValue,
} from './config-store.ts'

test('config paths generate their only variable name', () => {
  expect(parseConfigPath('stopal/mcp/token')).toEqual(['stopal', 'mcp', 'token'])
  expect(configVariable('stopal/mcp/token')).toBe('STOPAL_MCP_TOKEN')
  expect(configVariable('hetzner/token')).toBe('HETZNER_TOKEN')
  expect(() => parseConfigPath('Stopal/token')).toThrow()
})

test('path type checks are shared by every surface', () => {
  expect(() => assertConfigTypeFitsPath('fixture/url', 'url')).not.toThrow()
  expect(() => assertConfigTypeFitsPath('fixture/token', 'url')).toThrow(
    'type url does not fit config path fixture/token; its type segment is token',
  )
})

test('reserved config variables include exact names and dangerous prefixes', () => {
  expect(isReservedConfigVariable('PATH')).toBeTrue()
  expect(isReservedConfigVariable('NODE_OPTIONS')).toBeTrue()
  expect(isReservedConfigVariable('LD_PRELOAD')).toBeTrue()
  expect(isReservedConfigVariable('DYLD_INSERT_LIBRARIES')).toBeTrue()
  expect(isReservedConfigVariable('GIT_CONFIG_COUNT')).toBeTrue()
  expect(isReservedConfigVariable('SSH_AUTH_SOCK')).toBeTrue()
  expect(isReservedConfigVariable('FIXTURE_PATH')).toBeFalse()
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
  const candidates = configResolutionOrder('project').map((resolutionScope) => ({
    resolutionScope,
    value: resolutionScope,
  }))
  for (let index = 0; index < candidates.length; index++)
    expect(resolveConfigCandidate(candidates.slice(index), 'project')?.value).toBe(
      candidates[index]?.value,
    )
})

test('stored config rows classify into resolution scopes', () => {
  const project = { id: 'project', spaceId: 'project-space' }
  expect(
    configResolutionScope(
      { scope: 'user', projectId: 'project', reachSpaceIds: null },
      project,
      false,
    ),
  ).toBe('personal-project')
  expect(
    configResolutionScope({ scope: 'user', projectId: null, reachSpaceIds: null }, project, false),
  ).toBe('personal-space')
  expect(
    configResolutionScope(
      { scope: 'user', projectId: null, reachSpaceIds: ['project-space'] },
      project,
      true,
    ),
  ).toBe('personal-account')
  expect(
    configResolutionScope({ scope: 'user', projectId: null, reachSpaceIds: null }, project, true),
  ).toBe('personal-account')
  expect(
    configResolutionScope(
      { scope: 'space', projectId: 'project', reachSpaceIds: null },
      project,
      false,
    ),
  ).toBe('shared-project')
  expect(
    configResolutionScope({ scope: 'space', projectId: null, reachSpaceIds: null }, project, false),
  ).toBe('shared-space')
  expect(
    configResolutionScope({ scope: 'space', projectId: null, reachSpaceIds: null }, project, true),
  ).toBeNull()
  expect(
    configResolutionScope(
      { scope: 'space', projectId: 'other-project', reachSpaceIds: null },
      project,
      false,
    ),
  ).toBeNull()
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
