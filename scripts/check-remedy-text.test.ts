import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../shared/brand.ts'
import { accountRemedyReachFinding } from './check-refusal-remedy.ts'
import {
  plainRecordPullCitationFindings,
  remedyCommandCitationFindings,
} from './check-remedy-text.ts'

const known = [
  'project',
  'project list',
  'question',
  'question ruling',
  'question ruling list',
  'task',
] as const

test('classifies command citations against the complete registered path', () => {
  expect(remedyCommandCitationFindings('run ${PLATFORM_SLUG} project show alpha', known)).toEqual([
    `${PLATFORM_SLUG} project show`,
  ])
  expect(
    remedyCommandCitationFindings('run \\`${PLATFORM_SLUG} ruling list --changed-after\\`', known),
  ).toEqual([`${PLATFORM_SLUG} ruling`])
  expect(
    remedyCommandCitationFindings('${PLATFORM_SLUG} question ruling lst --json', known),
  ).toEqual([`${PLATFORM_SLUG} question ruling lst`])
})

test('refuses a registered compatibility shim when cited as a remedy', () => {
  expect(
    remedyCommandCitationFindings(
      'run `${PLATFORM_SLUG} credential resolve anthropic/oauth-token --project platform`',
      [...known, 'credential', 'credential resolve'],
    ),
  ).toEqual([`${PLATFORM_SLUG} credential resolve`])
})

test('skips prose and allowlisted non-command phrases while accepting a registered command', () => {
  expect(remedyCommandCitationFindings('${PLATFORM_SLUG} binary is unavailable', known)).toEqual([])
  expect(remedyCommandCitationFindings('${PLATFORM_SLUG} task client refuses', known)).toEqual([])
  expect(
    remedyCommandCitationFindings(
      'run \\`${PLATFORM_SLUG} question ruling list --changed-after\\`',
      known,
    ),
  ).toEqual([])
})

test('refuses plain record pull and allows targeted pulls and doc comments', () => {
  const finding =
    'plain record pull is a no-op under a live collect watcher; cite record pull --only <leg>, --since, or record sync'
  const placeholder = '${' + 'PLATFORM_SLUG}'
  expect(plainRecordPullCitationFindings(`run ${placeholder} record pull and retry`)).toEqual([
    finding,
  ])
  expect(plainRecordPullCitationFindings(`run ${PLATFORM_SLUG} record pull and retry`)).toEqual([
    finding,
  ])
  expect(plainRecordPullCitationFindings(`run ${placeholder} record pull --only tasks`)).toEqual([])
  expect(
    plainRecordPullCitationFindings(`run ${placeholder} record pull --since 2026-12-01`),
  ).toEqual([])
  expect(plainRecordPullCitationFindings(`// run ${placeholder} record pull`)).toEqual([])
  expect(plainRecordPullCitationFindings(` * run ${PLATFORM_SLUG} record pull`)).toEqual([])
})

test('refuses an account config set line without a reach and accepts one with it', () => {
  expect(
    accountRemedyReachFinding(`store it with ${PLATFORM_SLUG} config set github/token --account`),
  ).toContain('add `--reach all`')
  expect(
    accountRemedyReachFinding(
      `store it with ${PLATFORM_SLUG} config set github/token --account --reach all`,
    ),
  ).toBeNull()
  expect(accountRemedyReachFinding(`${PLATFORM_SLUG} config set a --space s --shared`)).toBeNull()
})
