import { expect, test } from 'bun:test'
import type { ProcessTreeSample } from '../resources/session-process-anchoring.ts'
import {
  HARNESS_SESSION_TEMP_GRACE_MS,
  harnessPidPastShells,
  isClaudeHarness,
  type ObservedHarnessSessionPublication,
  temporaryPublicationDisposition,
  unpublishedHarnessProcesses,
} from './harness-session-decision.ts'

const processFact = (pid: number, ppid: number, command: string): ProcessTreeSample => ({
  pid,
  ppid,
  command,
  cpu: 0,
  startTime: `start-${pid}`,
})

const publication = (
  pid: number,
  startTime: string,
  observedIdentity: ObservedHarnessSessionPublication['observedIdentity'] = 'live',
): ObservedHarnessSessionPublication => ({
  identity: { pid, startTime },
  session: `session-${pid}`,
  harness: 'claude-code',
  source: 'startup',
  published_at: new Date(0).toISOString(),
  observedIdentity,
})

test('classifies temporary publication entries by name and age', () => {
  const temporary = '.42-start.json.00000000-0000-4000-8000-000000000001.tmp'
  const now = 1_000_000
  expect(
    temporaryPublicationDisposition(temporary, now - HARNESS_SESSION_TEMP_GRACE_MS - 1, now),
  ).toBe('reap')
  expect(temporaryPublicationDisposition(temporary, now - HARNESS_SESSION_TEMP_GRACE_MS, now)).toBe(
    'keep',
  )
  expect(temporaryPublicationDisposition('42-start.json', 0, now)).toBe('ignore')
})

test('recognizes only a claude basename in the first command token', () => {
  expect(isClaudeHarness({ command: '/opt/bin/claude --resume' })).toBe(true)
  expect(isClaudeHarness({ command: 'claude --resume' })).toBe(true)
  expect(isClaudeHarness({ command: '/opt/bin/claude-code --resume' })).toBe(false)
  expect(isClaudeHarness({ command: 'bun /opt/bin/claude' })).toBe(false)
})

test('resolves the nearest non-shell process above POSIX shell wrappers', () => {
  const pythonDashClaude = [
    processFact(10, 20, 'python3 session-start.py'),
    processFact(20, 30, '/bin/dash -c hook'),
    processFact(30, 1, '/opt/bin/claude'),
  ]
  const shClaude = [processFact(40, 50, 'sh -c hook'), processFact(50, 1, 'claude')]
  const bashZshClaude = [
    processFact(60, 70, '/bin/bash -c hook'),
    processFact(70, 80, '/bin/zsh -l'),
    processFact(80, 1, 'claude'),
  ]
  const claude = [processFact(90, 1, 'claude')]

  expect(harnessPidPastShells(20, pythonDashClaude)).toEqual({ kind: 'publish', pid: 30 })
  expect(harnessPidPastShells(40, shClaude)).toEqual({ kind: 'publish', pid: 50 })
  expect(harnessPidPastShells(60, bashZshClaude)).toEqual({ kind: 'publish', pid: 80 })
  expect(harnessPidPastShells(90, claude)).toEqual({ kind: 'publish', pid: 90 })
})

test('recognizes a busybox sh applet as a shell wrapper', () => {
  const processes = [processFact(10, 20, '/bin/busybox sh hook'), processFact(20, 1, 'claude')]

  expect(harnessPidPastShells(10, processes)).toEqual({ kind: 'publish', pid: 20 })
})

test('refuses when process ancestry cannot establish a non-shell process', () => {
  const onlyShells = [
    processFact(10, 20, 'bash'),
    processFact(20, 1, 'dash'),
    processFact(1, 0, '/sbin/init'),
  ]
  const leavesTable = [processFact(30, 31, 'sh')]
  const loop = [processFact(40, 41, 'zsh'), processFact(41, 40, 'ksh')]

  expect(harnessPidPastShells(10, onlyShells)).toEqual({
    kind: 'refuse',
    reason: expect.stringContaining('reaches root at pid 1'),
  })
  expect(harnessPidPastShells(30, leavesTable)).toEqual({
    kind: 'refuse',
    reason: expect.stringContaining('leaves the table at pid 31'),
  })
  expect(harnessPidPastShells(40, loop)).toEqual({
    kind: 'refuse',
    reason: expect.stringContaining('loops at pid 40'),
  })
  expect(harnessPidPastShells(50, null)).toEqual({
    kind: 'refuse',
    reason: expect.stringContaining('process table unavailable'),
  })
})

test('measures Claude harnesses without a live publication for the same pid and start time', () => {
  const processes = [
    { pid: 10, startTime: 'current-10', command: '/opt/bin/claude --resume' },
    { pid: 11, startTime: 'current-11', command: 'claude --continue' },
    { pid: 12, startTime: 'current-12', command: 'bun test' },
  ]
  const publications = [publication(10, 'current-10')]

  expect(unpublishedHarnessProcesses(processes, publications)).toEqual([
    { pid: 11, startTime: 'current-11', command: 'claude --continue' },
  ])
})

test('a publication from an earlier process with the same pid does not hide the live process', () => {
  const process = { pid: 10, startTime: 'current-start', command: 'claude --continue' }

  expect(unpublishedHarnessProcesses([process], [publication(10, 'earlier-start')])).toEqual([
    process,
  ])
})

test('an unknown publication does not hide the live process', () => {
  const process = { pid: 10, startTime: 'current-start', command: 'claude --continue' }

  expect(
    unpublishedHarnessProcesses([process], [publication(10, 'current-start', 'unknown')]),
  ).toEqual([process])
})
