import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from './brand.ts'
import { missingTaskRefusal } from './task-missing.ts'

const firstLine = (value: string) => value.split('\n')[0]

test('missing task refusal names an unowned key prefix and its register remedy', () => {
  const refusal = missingTaskRefusal('ZZQ-1', null)
  expect(firstLine(refusal)).toBe('no task ZZQ-1')
  expect(refusal).toContain('no registered project owns key prefix ZZQ')
  expect(refusal).toContain(`\`${PLATFORM_SLUG} project list\``)
  expect(refusal).toContain(`\`${PLATFORM_SLUG} project set <project> --settings\``)
})

test('missing task refusal reports a failing tracker leg with its persisted evidence', () => {
  const refusal = missingTaskRefusal('STO-99', 'stopal', {
    source: 'tasks:stopal',
    status: 'failing',
    lastError: `tracker refused\ncleared by: reduce the source response`,
    consecutiveFailures: 3,
    failingSince: '2026-12-01T20:00:00.000Z',
  })
  expect(firstLine(refusal)).toBe('no task STO-99')
  expect(refusal).toContain('collector leg tasks:stopal is failing')
  expect(refusal).toContain('last error: tracker refused\ncleared by: reduce the source response')
  expect(refusal).toContain('consecutive failures: 3')
  expect(refusal).toContain('failing since: 2026-12-01T20:00:00.000Z')
  expect(refusal).toContain(`confirm with \`${PLATFORM_SLUG} record collector-legs\``)
})

test('missing task refusal reports a stale tracker leg', () => {
  const refusal = missingTaskRefusal('STO-99', 'stopal', {
    source: 'tasks:stopal',
    status: 'stale',
    lastError: null,
    consecutiveFailures: 0,
    failingSince: null,
  })
  expect(firstLine(refusal)).toBe('no task STO-99')
  expect(refusal).toContain('collector leg tasks:stopal is stale')
  expect(refusal).not.toContain('consecutive failures: 0')
  expect(refusal).toContain(
    `if it was just created or promoted in stopal's tracker, run \`${PLATFORM_SLUG} record pull --only tasks\` and retry`,
  )
})

test('missing task refusal gives the targeted refresh for a current tracker leg', () => {
  const refusal = missingTaskRefusal('STO-99', 'stopal', {
    source: 'tasks:stopal',
    status: 'current',
    lastError: null,
    failingSince: null,
  })
  expect(firstLine(refusal)).toBe('no task STO-99')
  expect(refusal).toContain(
    `if it was just created or promoted in stopal's tracker, run \`${PLATFORM_SLUG} record pull --only tasks\` and retry`,
  )
})

test('missing task refusal treats an owner without a tracker leg as healthy', () => {
  const refusal = missingTaskRefusal('DEV-99', 'workshop')
  expect(firstLine(refusal)).toBe('no task DEV-99')
  expect(refusal).toContain(
    `if it was just created or promoted in workshop's tracker, run \`${PLATFORM_SLUG} record pull --only tasks\` and retry`,
  )
})
