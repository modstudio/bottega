import { expect, test } from 'bun:test'
import { machineWakeCommand } from './machine-wake-command.ts'

test('quiet wake writes nothing on success and one stderr line on refusal', async () => {
  const stdout: string[] = []
  const stderr: string[] = []
  const exitCodes: number[] = []
  const dependencies = {
    wake: async () => ({ branch: 'already-running' as const, serverId: 1, elapsedMs: 2 }),
    log: (line: string) => stdout.push(line),
    error: (line: string) => stderr.push(line),
    setExitCode: (code: number) => exitCodes.push(code),
  }
  await machineWakeCommand('10000000-0000-4000-8000-000000000003', true, dependencies)
  expect({ stdout, stderr, exitCodes }).toEqual({ stdout: [], stderr: [], exitCodes: [] })

  dependencies.wake = async () => {
    throw new Error('wake refused\r\nwith detail')
  }
  await machineWakeCommand('linux-1', true, dependencies)
  expect(stderr).toEqual(['wake refused with detail'])
  expect(exitCodes).toEqual([1])
})
