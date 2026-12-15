import { expect, test } from 'bun:test'
import {
  decideMachineConfigMigration,
  type MigrationMappedValue,
} from './machine-config-migration-decision.ts'

const mapped = (
  stored: string | number | undefined,
  type: 'string' | 'integer' = 'string',
): MigrationMappedValue => ({
  variable: 'BOTTEGA_HOSTED_URL',
  key: 'hub.url',
  type,
  stored,
})

test('decides to move an unset mapped variable', () => {
  expect(
    decideMachineConfigMigration(
      [{ line: 2, name: 'BOTTEGA_HOSTED_URL', value: 'https://hub.example.test' }],
      [mapped(undefined)],
    ),
  ).toEqual({
    moves: [
      {
        key: 'hub.url',
        value: 'https://hub.example.test',
        variable: 'BOTTEGA_HOSTED_URL',
      },
    ],
    drops: [],
    conflicts: [],
  })
})

test('decides to drop a mapped variable matching the stored value', () => {
  expect(
    decideMachineConfigMigration(
      [{ line: 3, name: 'BOTTEGA_HOSTED_URL', value: 'https://hub.example.test' }],
      [mapped('https://hub.example.test')],
    ).drops,
  ).toEqual([{ kind: 'matching', line: 3, name: 'BOTTEGA_HOSTED_URL' }])
})

test('decides a conflict without returning its value', () => {
  const decision = decideMachineConfigMigration(
    [{ line: 4, name: 'BOTTEGA_HOSTED_URL', value: 'https://other.example.test' }],
    [mapped('https://hub.example.test')],
  )
  expect(decision.conflicts).toEqual([{ line: 4, variable: 'BOTTEGA_HOSTED_URL', key: 'hub.url' }])
  expect(JSON.stringify(decision.conflicts)).not.toContain('other.example.test')
})

test('decides to drop an unmapped variable by line and name', () => {
  expect(
    decideMachineConfigMigration(
      [{ line: 5, name: 'UNMAPPED_ENDPOINT', value: 'https://unused.example.test' }],
      [],
    ).drops,
  ).toEqual([{ kind: 'unmapped', line: 5, name: 'UNMAPPED_ENDPOINT' }])
})

test('decides to drop an unparseable line by line number', () => {
  expect(decideMachineConfigMigration([{ line: 6, unparseable: true }], []).drops).toEqual([
    { kind: 'unparseable', line: 6 },
  ])
})

test('conflicts every line when mapped variables for one key have different values', () => {
  const decision = decideMachineConfigMigration(
    [
      { line: 2, name: 'BOTTEGA_MODEL_HOST_URL', value: 'https://canonical.example.test' },
      { line: 4, name: 'BOTTEGA_LOCAL_BASE_URL', value: 'https://legacy.example.test' },
    ],
    [
      {
        variable: 'BOTTEGA_MODEL_HOST_URL',
        key: 'model_host.url',
        type: 'string',
        stored: undefined,
      },
      {
        variable: 'BOTTEGA_LOCAL_BASE_URL',
        key: 'model_host.url',
        type: 'string',
        stored: undefined,
      },
    ],
  )

  expect(decision.moves).toEqual([])
  expect(decision.conflicts).toEqual([
    { line: 2, variable: 'BOTTEGA_MODEL_HOST_URL', key: 'model_host.url' },
    { line: 4, variable: 'BOTTEGA_LOCAL_BASE_URL', key: 'model_host.url' },
  ])
  expect(JSON.stringify(decision.conflicts)).not.toContain('example.test')
})

test('moves one value when duplicate mapped lines for one key agree', () => {
  expect(
    decideMachineConfigMigration(
      [
        { line: 2, name: 'BOTTEGA_HOSTED_URL', value: 'https://hub.example.test' },
        { line: 4, name: 'BOTTEGA_HOSTED_URL', value: 'https://hub.example.test' },
      ],
      [mapped(undefined)],
    ).moves,
  ).toEqual([
    {
      key: 'hub.url',
      value: 'https://hub.example.test',
      variable: 'BOTTEGA_HOSTED_URL',
    },
  ])
})
