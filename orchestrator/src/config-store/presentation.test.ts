import { expect, test } from 'bun:test'
import { presentConfigValue } from './presentation.ts'

test('listed-value presentation exposes a secret hint without a value', () => {
  expect(
    presentConfigValue({
      path: 'fixture/token',
      variable: 'FIXTURE_TOKEN',
      type: 'token',
      scope: 'user',
      projectId: null,
      mode: 'default',
      environment: 'local',
      plainValue: undefined,
      hint: 'fixt…oken',
    }),
  ).toEqual({
    path: 'fixture/token',
    variable: 'FIXTURE_TOKEN',
    type: 'token',
    scope: 'user',
    source: 'user',
    projectId: null,
    mode: 'default',
    environment: 'local',
    hint: 'fixt…oken',
  })
})
