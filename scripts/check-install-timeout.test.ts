import { expect, test } from 'bun:test'
import { awaitInstall } from './check-install-timeout.ts'

test('kills a stalled install and reports the limit', async () => {
  const exit = Promise.withResolvers<number>()
  const child = {
    exited: exit.promise,
    kill(signal?: string | number) {
      exit.resolve(signal === 'SIGKILL' ? 137 : 0)
    },
  }
  await expect(awaitInstall(child, 0)).rejects.toThrow('bun install exceeded its 0 minute timeout')
  expect(await child.exited).toBe(137)
})
