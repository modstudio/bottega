import { expect, test } from 'bun:test'
import { parseReleaseRungs, releaseRungsFromRegister } from './release-rungs.ts'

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
