import { expect, test } from 'bun:test'
import { transactKeyBlock } from './ssh-key-transaction.ts'
import { planSshBlock } from './ssh-render.ts'

const original = '# original\r\n'
function fakeSession(originalBytes = original) {
  let remote = originalBytes
  let keep = false
  let closed = false
  return {
    remote: () => remote,
    retaining: () => keep,
    open: async () => ({
      original: originalBytes,
      async apply(next: string) {
        remote = next
        return remote
      },
      async retainRemoval() {
        if (closed) throw new Error('session dropped before acknowledgement')
        keep = true
      },
      async finish(decision: 'commit' | 'restore') {
        if (closed) throw new Error('session dropped after acknowledgement')
        keep = decision === 'commit'
        if (!keep) remote = originalBytes
      },
      async close() {
        closed = true
        if (!keep) remote = originalBytes
      },
    }),
  }
}

test('the record is written after fresh proof while the key-file change is still pending', async () => {
  const { open, remote, retaining } = fakeSession()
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
      expect(retaining()).toBe(false)
      return { outcome: 'written' }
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
        record: async () => ({ outcome: result, writeError: 'signed time conflict' }),
        retry: 'ssh add',
      }),
    ).rejects.toThrow(/(?=.*restored)(?=.*signed time conflict).*retry ssh add$/)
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
        record: async () => ({ outcome: result, writeError: 'signed time conflict' }),
        retry: 'ssh remove operator@fixture',
      }),
    ).rejects.toThrow(
      removed
        ? /could not be verified.*signed time conflict.*retry ssh remove operator@fixture --forget$/
        : /restored.*signed time conflict.*retry ssh remove operator@fixture$/,
    )
    expect(remote()).toBe(removed ? original : installed)
  },
)

test.each([
  ['before', 'written', 'session dropped before acknowledgement'],
  ['after', 'written', 'Record removal was verified'],
  ['after', 'unknown', 'Record removal could not be verified'],
  ['after', 'absent', 'Restoration failed and the record still names the login'],
] as const)(
  'removal dropped %s acknowledgement with record outcome %s',
  async (phase, outcome, message) => {
    const installed = planSshBlock(original, 'authorized_keys', 'ssh-ed25519 AAAA', 'bottom')
    const { open, remote, retaining } = fakeSession(installed)
    const session = await open()
    let proofPassed = false
    let recordCalled = false
    await expect(
      transactKeyBlock({
        open: async () => session,
        body: null,
        async verify(contents) {
          expect(contents).toBe(original)
          expect(retaining()).toBe(false)
          if (phase === 'before') await session.close()
          proofPassed = true
        },
        async record() {
          expect(proofPassed).toBe(true)
          expect(retaining()).toBe(true)
          recordCalled = true
          await session.close()
          return { outcome }
        },
        retry: 'ssh remove operator@fixture',
      }),
    ).rejects.toThrow(
      phase === 'before'
        ? message
        : new RegExp(`${message}.*retry ssh remove operator@fixture --forget$`),
    )
    expect(recordCalled).toBe(phase === 'after')
    expect(remote()).toBe(phase === 'after' ? original : installed)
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
        return { outcome: 'written' }
      },
      retry: 'ssh add',
    }),
  ).rejects.toThrow('read-back does not match')
  expect(observed).toBe(false)
  expect(remote()).toBe(original)
})
