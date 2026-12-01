import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DIST_MANIFEST } from '../../../shared/install-root.ts'
import {
  parseReleaseRungs,
  releaseRungsFromRegister,
  writeRegisteredReleaseRungs,
} from './release-rungs.ts'

test('release rung parsing retains only the tracked snapshot fields', () => {
  expect(
    parseReleaseRungs(
      JSON.stringify({
        rungs: [
          {
            name: 'hosted-api',
            branch: 'main',
            live: 'read hosted api',
            idleMs: 25,
            totalMs: 50,
            requiredWhenChanged: ['orchestrator/deploy/api/**'],
            entryPoints: ['orchestrator/src/record/record-api-server.ts'],
            onDemand: true,
          },
        ],
      }),
    ),
  ).toEqual({
    rungs: [
      {
        name: 'hosted-api',
        branch: 'main',
        live: 'read hosted api',
        idleMs: 25,
        totalMs: 50,
        requiredWhenChanged: ['orchestrator/deploy/api/**'],
        entryPoints: ['orchestrator/src/record/record-api-server.ts'],
        onDemand: true,
      },
    ],
  })
})

test('release rung parsing validates positive integer bounds', () => {
  expect(() =>
    parseReleaseRungs(
      JSON.stringify({
        rungs: [{ name: 'hosted-api', branch: 'main', live: 'read hosted api', idleMs: 0 }],
      }),
    ),
  ).toThrow('idleMs must be a positive integer in milliseconds')
})

test('release rung parsing refuses bounds above six hours', () => {
  expect(() =>
    parseReleaseRungs(
      JSON.stringify({
        rungs: [
          { name: 'hosted-api', branch: 'main', live: 'read hosted api', totalMs: 21_600_001 },
        ],
      }),
    ),
  ).toThrow('totalMs must be at most 21600000 milliseconds (6 hours)')
})

test('release rung generation refuses a register rung without a live probe', () => {
  expect(() =>
    releaseRungsFromRegister([
      {
        name: 'hosted-api',
        branch: 'main',
      },
    ]),
  ).toThrow('does not declare a commit live probe')
})

test('release rung generation refuses a release install outside a checkout before writing', () => {
  const root = mkdtempSync(join(tmpdir(), 'release-rungs-install-'))
  const file = join(root, 'scripts/quality/release-rungs.json')
  try {
    mkdirSync(join(root, 'scripts/quality'), { recursive: true })
    writeFileSync(join(root, DIST_MANIFEST), '{}')
    expect(() =>
      writeRegisteredReleaseRungs(root, {
        gitToplevel: () => null,
        registeredCheckoutPath: () => null,
      }),
    ).toThrow('refusal: release.checkout-not-found')
    expect(existsSync(file)).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
