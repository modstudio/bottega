import { expect, test } from 'bun:test'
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
    'sandbox refusal: granted writable roots do not exist: /missing/writable-root. The launch path must create each granted writable root before the sandbox argv is built.',
  )
  expect(launched).toBe(false)
})
