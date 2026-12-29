import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { createSandboxRuntimeConfig, sandboxLaunchArgv } from './sandbox.ts'

test('sandbox launch refuses a missing writable root before building an argv', async () => {
  const profile = createSandboxRuntimeConfig({
    network: {
      allowedDomains: [],
      deniedDomains: [],
      allowUnixSockets: [],
      allowLocalBinding: false,
    },
    filesystem: {
      denyRead: [],
      allowWithinDeny: [],
      allowWrite: ['/missing/writable-root'],
      denyWrite: [],
    },
  })
  let launched = false
  const launch: Parameters<typeof sandboxLaunchArgv>[5] = async () => {
    launched = true
    return ['unexpected']
  }

  await expect(
    sandboxLaunchArgv(profile, '/bin/true', [], '/tmp', process.env, launch),
  ).rejects.toThrow(
    `${PLATFORM_SLUG} sandbox refusal: granted writable roots do not exist: /missing/writable-root. The launch path that grants each root must create it before sandboxLaunchArgv, as prepareWritingAcpRunDirectories does for the writer harness root.`,
  )
  expect(launched).toBe(false)
})

test('every sandbox launch denies writes to the SSH folder', async () => {
  const home = mkdtempSync(join(tmpdir(), 'launch-ssh-'))
  let denied: string[] = []
  try {
    await sandboxLaunchArgv(
      {
        network: {
          allowedDomains: [],
          deniedDomains: [],
          allowUnixSockets: [],
          allowLocalBinding: false,
        },
        filesystem: { denyRead: [], allowWithinDeny: [], allowWrite: [home], denyWrite: [] },
      },
      '/bin/true',
      [],
      home,
      { HOME: home },
      async (config) => {
        denied = config.filesystem.denyWrite
        return []
      },
    )
    expect(denied).toContain(join(homedir(), '.ssh'))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
