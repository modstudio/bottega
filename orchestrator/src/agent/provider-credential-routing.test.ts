import { expect, test } from 'bun:test'
import { ConfigClientError } from '../../../shared/config-client.ts'
import type { Project } from '../project/projects.ts'
import { providerCredentialRouting } from './provider-credential-routing.ts'

const project = { name: 'fixture' } as Project

test('a config client failure leaves every provider credential fact unknown', async () => {
  const { facts } = await providerCredentialRouting(project, async () => {
    throw new ConfigClientError('unreachable', '/v1/config/values')
  }, ['openrouter'])

  expect(facts.size).toBeGreaterThan(0)
  expect([...facts.values()]).toEqual(expect.arrayContaining([{ status: 'unknown' }]))
  expect([...facts.values()].every((fact) => fact.status === 'unknown')).toBeTrue()
})

test('a non-client failure refuses every provider credential fact', async () => {
  const { facts } = await providerCredentialRouting(project, async () => {
    throw new Error('credential refused')
  }, ['openrouter'])

  expect(facts.size).toBeGreaterThan(0)
  expect(
    [...facts.values()].every(
      (fact) => fact.status === 'refused' && fact.refusal === 'credential refused',
    ),
  ).toBeTrue()
})
