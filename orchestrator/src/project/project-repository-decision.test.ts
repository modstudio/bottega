import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { recordedProjectRepository } from './project-repository-decision.ts'

test('records an origin when unset and accepts the matching declaration', () => {
  expect(
    recordedProjectRepository({ project: 'probe', declared: undefined, current: 'acme/probe' }),
  ).toBe('acme/probe')
  expect(
    recordedProjectRepository({ project: 'probe', declared: 'ACME/Probe', current: 'acme/probe' }),
  ).toBe('acme/probe')
})

test('refuses a repository that differs from the checkout origin with the correction', () => {
  expect(() =>
    recordedProjectRepository({
      project: 'probe',
      declared: 'other/probe',
      current: 'acme/probe',
    }),
  ).toThrow(
    `probe: declared repository other/probe differs from checkout origin acme/probe\nrefusal: project.repository-mismatch\ncleared by: ${PLATFORM_SLUG} project set probe --settings '{"repository":"acme/probe"}'`,
  )
})
