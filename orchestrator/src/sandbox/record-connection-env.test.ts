import { expect, test } from 'bun:test'
import {
  isForwardedChildEnvName,
  RECORD_CONNECTION_ENV_NAMES,
  withheldClassNamesForwardedFrom,
} from './record-connection-env.ts'

test('childEnv does not forward record connection names', () => {
  expect(RECORD_CONNECTION_ENV_NAMES.has('BOTTEGA_RECORD_URL')).toBe(true)
  expect(RECORD_CONNECTION_ENV_NAMES.has('BOTTEGA_RECORD_MIGRATE_URL')).toBe(true)
  expect(isForwardedChildEnvName('BOTTEGA_RECORD_URL')).toBe(false)
  expect(isForwardedChildEnvName('BOTTEGA_RECORD_MIGRATE_URL')).toBe(false)
})

test('BOTTEGA_ names other than record connections are forwarded, and unrelated names are not', () => {
  expect(isForwardedChildEnvName('BOTTEGA_ORCHESTRATOR_DB')).toBe(true)
  expect(isForwardedChildEnvName('BOTTEGA_RUN_ID')).toBe(true)
  expect(isForwardedChildEnvName('PATH')).toBe(true)
  expect(isForwardedChildEnvName('SECRET_TOKEN')).toBe(false)
})

test('a parent environment holding both record connection names forwards neither as withheld-class', () => {
  expect(
    withheldClassNamesForwardedFrom([
      'BOTTEGA_RECORD_URL',
      'BOTTEGA_RECORD_MIGRATE_URL',
      'BOTTEGA_ORCHESTRATOR_DB',
      'PATH',
    ]),
  ).toEqual([])
})
