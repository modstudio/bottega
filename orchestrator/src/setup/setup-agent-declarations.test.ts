import { expect, test } from 'bun:test'
import type { RecordSpaceAgent } from '../record/record-space-agents.ts'
import {
  declarationDrift,
  declaredContextUpdate,
  type LocalAgentDeclaration,
  missingDeclaration,
  probesWithoutProject,
  probesWithProject,
  setupAgentsWithDeclarations,
} from './setup-agent-declarations.ts'

const declared = (overrides: Partial<RecordSpaceAgent> = {}): RecordSpaceAgent => ({
  name: 'worker',
  harness: 'codex',
  backend: 'vendor',
  model: 'gpt',
  baseUrl: null,
  transport: 'cli',
  provider: null,
  apiKeySecret: 'provider-key',
  requestSettings: null,
  jobs: ['writing'],
  preferredJobs: null,
  maxConcurrent: 2,
  contextTokens: null,
  routeMetered: false,
  trainsOnInputs: false,
  secondOnly: false,
  operatedBy: 'vendor',
  billing: 'subscription',
  enabled: true,
  disabledReason: null,
  ...overrides,
})

const local = (overrides: Partial<LocalAgentDeclaration> = {}): LocalAgentDeclaration => ({
  ...declared(),
  enabled: true,
  probedAt: null,
  ...overrides,
})

test('missing table offers valid rows and copies only the secret name', () => {
  expect(missingDeclaration(declared(), undefined)).toEqual({
    kind: 'register',
    registration: {
      name: 'worker',
      mutation: expect.objectContaining({ apiKeySecret: 'provider-key' }),
    },
  })
})

test('missing table registers a declared context window', () => {
  expect(missingDeclaration(declared({ contextTokens: 200_000 }), undefined)).toMatchObject({
    kind: 'register',
    registration: { mutation: { contextTokens: 200_000 } },
  })
})

test('missing table carries a disabled declaration and its reason', () => {
  expect(
    missingDeclaration(
      declared({ enabled: false, disabledReason: 'subscription ended' }),
      undefined,
    ),
  ).toMatchObject({
    kind: 'register',
    registration: {
      mutation: { enabled: false, reason: 'subscription ended' },
    },
  })
})

test.each([
  [{ backend: null }, 'backend'],
  [{ backend: 'future' }, 'backend'],
  [{ operatedBy: 'self' }, 'operatedBy'],
] as const)('missing table notices an unregistrable %s', (overrides, field) => {
  expect(missingDeclaration(declared(overrides), undefined)).toEqual({ kind: 'notice', field })
})

test('drift table names declared fields and ignores probe state', () => {
  expect(declarationDrift(declared(), local({ model: 'other', probedAt: 'now' }))).toEqual([
    'model',
  ])
})

test('drift table names a differing declared context window', () => {
  expect(
    declarationDrift(declared({ contextTokens: 200_000 }), local({ contextTokens: 100_000 })),
  ).toEqual(['contextTokens'])
})

test('a hosted window fills a local row without a declared window and is not drift', () => {
  const declaration = declared({ contextTokens: 200_000 })
  const existing = local({ contextTokens: null })

  expect(declaredContextUpdate(declaration, existing)).toEqual({
    name: 'worker',
    contextTokens: 200_000,
  })
  expect(declarationDrift(declaration, existing)).toEqual([])
})

test('drift table ignores request settings object key order', () => {
  expect(
    declarationDrift(
      declared({ requestSettings: { alpha: 1, beta: 2 } }),
      local({ requestSettings: { beta: 2, alpha: 1 } }),
    ),
  ).toEqual([])
})

test('probe tables include only never-probed rows and pending registrations', () => {
  const registrations = [{ name: 'new', mutation: { harness: 'codex' as const } }]
  const existingProbeNames = ['worker']
  expect(probesWithProject({ existingProbeNames, registrations, projectPath: '/project' })).toEqual(
    ['new', 'worker'],
  )
  expect(probesWithoutProject({ existingProbeNames, registrations })).toEqual(['new', 'worker'])
})

test('probe tables exclude pending disabled registrations', () => {
  expect(
    probesWithProject({
      existingProbeNames: [],
      registrations: [
        { name: 'disabled', mutation: { harness: 'grok', enabled: false, reason: 'retired' } },
      ],
      projectPath: '/project',
    }),
  ).toEqual([])
})

test('one setup projection includes declared registrations and disablements for harness planning', () => {
  const existing = local()
  const projected = setupAgentsWithDeclarations(
    [{ name: existing.name, harness: existing.harness, enabled: true, probePassed: false }],
    [existing],
    [
      declared({ enabled: false, disabledReason: 'subscription ended' }),
      declared({ name: 'goose-team', harness: 'goose', enabled: true }),
    ],
  )

  expect(projected).toContainEqual(expect.objectContaining({ name: 'worker', enabled: false }))
  expect(projected).toContainEqual(
    expect.objectContaining({ name: 'goose-team', harness: 'goose', enabled: true }),
  )
})
