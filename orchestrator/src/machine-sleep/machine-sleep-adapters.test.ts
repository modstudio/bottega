import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  readMachineSleepLastBusy,
  writeMachineSleepLastBusy,
} from './machine-sleep-adapters.ts'

test('the durable last-busy observation round trips through the configured state root', () => {
  const root = mkdtempSync(join(tmpdir(), 'machine-sleep-last-busy-'))
  const env = { BOTTEGA_STATE_HOME: root }
  try {
    expect(readMachineSleepLastBusy(env)).toBeNull()
    expect(writeMachineSleepLastBusy(1_797_163_200_000, env)).toBe(true)
    expect(readMachineSleepLastBusy(env)).toBe(1_797_163_200_000)
  } finally {
    rmSync(root, { recursive: true })
  }
})
