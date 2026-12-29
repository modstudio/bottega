import { expect, test } from 'bun:test'
import { transactKeyBlock } from './ssh-key-transaction.ts'
import { planSshBlock } from './ssh-render.ts'

const original = '# original\r\n'
function fakeSession(originalBytes = original) {
  let remote = originalBytes
  let committed = false
  return {
    remote: () => remote,
    open: async () => ({
      original: originalBytes,
      async apply(next: string) {
        remote = next
        return remote
      },
      async finish(decision: 'commit' | 'restore') {
        committed = decision === 'commit'
        if (!committed) remote = originalBytes
      },
      async close() {
        if (!committed) remote = originalBytes
      },
    }),
  }
}

test('the record is written after fresh proof while the key-file change is still pending', async () => {
  const { open, remote } = fakeSession()
  const body = 'ssh-ed25519 AAAA'
  const desired = planSshBlock(original, 'authorized_keys', body, 'bottom')
  let proven = false
  await transactKeyBlock({
    open,
    body,
    retry: 'ssh add',
    async verify(contents) {
      expect(contents).toBe(desired)
      expect(remote()).toBe(desired)
      proven = true
    },
    async record() {
      expect(proven).toBe(true)
      return 'written'
    },
  })
  expect(remote()).toBe(desired)
})

test.each(['absent', 'unknown'] as const)(
  'add restores prior bytes when the record change is %s',
  async (result) => {
    const { open, remote } = fakeSession()
    await expect(
      transactKeyBlock({
        open,
        body: 'ssh-ed25519 AAAA',
        verify: async () => {},
        record: async () => result,
        retry: 'ssh add',
      }),
    ).rejects.toThrow('restored')
    expect(remote()).toBe(original)
  },
)

test('applying a block leaves an unterminated unmanaged line unchanged when the block is later removed', async () => {
  const original = '# no trailing newline'
  const { open, remote } = fakeSession(original)
  await transactKeyBlock({
    open,
    body: 'ssh-ed25519 AAAA',
    verify: async () => {},
    retry: 'ssh add',
  })
  expect(remote().endsWith(original)).toBe(true)
  expect(planSshBlock(remote(), 'authorized_keys', null, 'bottom')).toBe(original)
})

test.each([
  ['absent', false],
  ['unknown', true],
] as const)(
  'removal handles a %s record result with the required remote key state',
  async (result, removed) => {
    const installed = planSshBlock(original, 'authorized_keys', 'ssh-ed25519 AAAA', 'bottom')
    const { open, remote } = fakeSession(installed)
    await expect(
      transactKeyBlock({
        open,
        body: null,
        async verify(contents) {
          expect(contents).toBe(original)
        },
        record: async () => result,
        retry: 'ssh remove --forget',
      }),
    ).rejects.toThrow(removed ? 'could not be verified' : 'restored')
    expect(remote()).toBe(removed ? original : installed)
  },
)

test('unconfirmed remote bytes prevent both authentication proof and record mutation', async () => {
  const { open, remote } = fakeSession()
  let observed = false
  await expect(
    transactKeyBlock({
      async open() {
        const session = await open()
        return {
          ...session,
          async apply(next) {
            await session.apply(next)
            return '# modified after apply\n'
          },
        }
      },
      body: 'ssh-ed25519 AAAA',
      async verify() {
        observed = true
      },
      async record() {
        observed = true
        return 'written'
      },
      retry: 'ssh add',
    }),
  ).rejects.toThrow('read-back does not match')
  expect(observed).toBe(false)
  expect(remote()).toBe(original)
})
