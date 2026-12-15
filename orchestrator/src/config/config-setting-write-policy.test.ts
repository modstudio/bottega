import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { assertConfigSettingWriteAllowed } from './config-setting-write-policy.ts'

const operatorPid = 400
const operatorInventory = {
  ascertainable: true as const,
  rows: [
    {
      pid: operatorPid,
      ppid: 1,
      pgid: operatorPid,
      command: `${PLATFORM_SLUG} config set`,
    },
  ],
}

test('an orchestrator worker run cannot write autonomy while an operator process can', () => {
  expect(() =>
    assertConfigSettingWriteAllowed('autonomy.release', 'promote', { BOTTEGA_RUN_ID: '6731' }),
  ).toThrow(
    `refusing user-only machine config write from an orchestrator worker run\nrefusal: config.worker-run-user-only\ncleared by: ask the user to run ${PLATFORM_SLUG} config set autonomy.ship-to production`,
  )
  expect(() =>
    assertConfigSettingWriteAllowed(
      'autonomy.release',
      'promote',
      {},
      operatorPid,
      operatorInventory,
    ),
  ).not.toThrow()
})

test('a descendant of an orchestrator run executor cannot write autonomy after unsetting its run id', () => {
  const inventory = {
    ascertainable: true as const,
    rows: [
      { pid: 100, ppid: 1, pgid: 100, command: 'bun orchestrator/src/run/exec.ts 6731 prompt job' },
      { pid: 200, ppid: 100, pgid: 100, command: 'codex worker' },
      {
        pid: 300,
        ppid: 200,
        pgid: 100,
        command: `${PLATFORM_SLUG} config set autonomy.release promote`,
      },
    ],
  }
  expect(() =>
    assertConfigSettingWriteAllowed('autonomy.release', 'promote', {}, 300, inventory),
  ).toThrow('refusing user-only machine config write from an orchestrator worker run')
  expect(() =>
    assertConfigSettingWriteAllowed('autonomy.release', 'promote', {}, 400, inventory),
  ).not.toThrow()
})

test('an orchestrator worker run cannot change machine delegation', () => {
  expect(() =>
    assertConfigSettingWriteAllowed('delegation.implement', 'harness', { BOTTEGA_RUN_ID: '6731' }),
  ).toThrow(
    `refusing user-only machine config write from an orchestrator worker run\nrefusal: config.worker-run-user-only\ncleared by: ask the user to run ${PLATFORM_SLUG} config set --machine delegation.implement harness`,
  )
  expect(() =>
    assertConfigSettingWriteAllowed('delegation.review', undefined, { BOTTEGA_RUN_ID: '6731' }),
  ).toThrow(
    `refusing user-only machine config write from an orchestrator worker run\nrefusal: config.worker-run-user-only\ncleared by: ask the user to run ${PLATFORM_SLUG} config delete --machine delegation.review`,
  )
})

test('an explicit invalid ship-to write is refused with the shared allowed list', () => {
  expect(() =>
    assertConfigSettingWriteAllowed(
      'autonomy.release',
      'automatic',
      {},
      operatorPid,
      operatorInventory,
    ),
  ).toThrow('expected one of branch, trunk, production')
})
