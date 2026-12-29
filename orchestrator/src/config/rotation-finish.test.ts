import { expect, spyOn, test } from 'bun:test'
import {
  type ConfigClient,
  ConfigClientError,
  type ConfigSecret,
  type DataKey,
} from '../../../shared/config-client.ts'
import { machineKeyId } from '../../../shared/machine-key-id.ts'
import * as envelopes from '../../../shared/secret-envelope.ts'
import { finishRotation, rotationWarnings } from './rotation-finish.ts'

const who = { spaceId: 'fixture-space', userId: 'fixture-user' }
const value = new TextEncoder().encode('fixture plaintext')
type LiveRow = ConfigSecret & { envelope: string }

async function fixture() {
  const pair = await envelopes.generateMachineKeyPair()
  const keyId = await machineKeyId(pair.publicKey)
  const machine = { ...pair, keyId }
  const trust = {
    [keyId]: { public_key: Buffer.from(pair.publicKey).toString('base64url'), label: 'fixture' },
  }
  const deks = new Map<string, Uint8Array>()
  const keys = new Map<string, DataKey>()
  for (const version of [1, 2, 3]) {
    const id = `key-${version}`
    const dek = envelopes.generateDataKey()
    const wrap = await envelopes.wrapDataKey({
      dek,
      wrapContext: { spaceId: who.spaceId, dekId: id, dekVersion: version },
      senderPrivateKey: machine.privateKey,
      senderPublicKey: machine.publicKey,
      recipientPublicKey: machine.publicKey,
    })
    deks.set(id, dek)
    keys.set(id, {
      id,
      version,
      createdAt: '2026-12-28T12:00:00Z',
      retiredAt: null,
      wraps: [
        {
          senderKeyId: keyId,
          recipientKeyId: keyId,
          enc: Buffer.from(wrap.enc).toString('base64url'),
          ciphertext: Buffer.from(wrap.ciphertext).toString('base64url'),
        },
      ],
    })
  }
  const current = keys.get('key-3')!
  const mock = {
    listSecrets: async (): Promise<ConfigSecret[]> => [],
    getSecret: async (_key: string): Promise<LiveRow> => {
      throw new Error('unexpected read')
    },
    getDataKey: async (id: string, _recipient: string, _destination: unknown) => keys.get(id)!,
    putSecret: async (_key: string, _input: Parameters<ConfigClient['putSecret']>[1]) => {},
    currentDataKey: async () => current,
    listDataKeys: async () => [...keys.values()],
    retireDataKey: async (_id: string) => ({ retired: true, waiting: 0 }),
  }
  const run = () =>
    finishRotation(
      {
        client: mock as unknown as ConfigClient,
        who,
        machine,
        trust,
        retry: 'config set',
        typed: { list: async () => [], reseal: async () => false },
      },
      current,
      deks.get(current.id)!,
    )

  function secret(key: string, dekId: string, rowVersion: number): LiveRow {
    const envelope = envelopes.sealValue({
      dek: deks.get(dekId)!,
      plaintext: value,
      valueContext: {
        spaceId: who.spaceId,
        userId: null,
        keyName: key,
        environment: 'default',
        dekId,
        rowVersion,
      },
    })
    return {
      key,
      id: `id-${key}`,
      dekId,
      rowVersion,
      environment: 'default',
      scope: 'space',
      updatedAt: current.createdAt,
      envelope: Buffer.from(envelope).toString('base64url'),
    }
  }
  return { mock, run, secret }
}

test.each(['key-2', 'key-3'])(
  'legacy rotation reads the live row once when it moved to %s after listing',
  async (liveKey) => {
    const { mock, run, secret } = await fixture()
    const listed = secret('TOKEN', 'key-1', 1)
    const live = secret(listed.key, liveKey, 2)
    const writes: unknown[] = []
    mock.listSecrets = async () => [listed]
    mock.getSecret = async () => live
    mock.putSecret = async (_key, write) => {
      writes.push(write)
    }
    const read = spyOn(mock, 'getSecret')
    const getKey = spyOn(mock, 'getDataKey')
    const result = await run()
    expect(read).toHaveBeenCalledTimes(1)
    if (liveKey === 'key-3') {
      expect(result.completed).toEqual([])
      expect(writes).toEqual([])
      expect(getKey).not.toHaveBeenCalled()
    } else {
      expect(result.completed).toEqual(['space:default:TOKEN'])
      expect(writes).toEqual([
        expect.objectContaining({
          dekId: 'key-3',
          expectedRowVersion: live.rowVersion,
          expectedRowId: live.id,
        }),
      ])
      expect(getKey.mock.calls).toEqual([['key-2', expect.any(String), expect.any(Object)]])
    }
  },
)

test('legacy rotation retries once when its data key is retired before the write', async () => {
  const { mock, run, secret } = await fixture()
  const live = secret('TOKEN', 'key-1', 1)
  mock.listSecrets = async () => [live]
  mock.getSecret = async () => live
  const write = spyOn(mock, 'putSecret').mockRejectedValueOnce(
    new ConfigClientError('response', '/v1/config/secrets/TOKEN', 422, {
      error: 'data key is absent or retired; GET /v1/config/data-keys/current',
    }),
  )
  const refresh = spyOn(mock, 'currentDataKey')
  expect((await run()).completed).toEqual(['space:default:TOKEN'])
  expect(refresh).toHaveBeenCalledTimes(1)
  expect(write).toHaveBeenCalledTimes(2)
})

test('a corrupt newly sealed legacy envelope stops rotation before either write or retirement', async () => {
  const { mock, run, secret } = await fixture()
  const live = secret('TOKEN', 'key-1', 1)
  mock.listSecrets = async () => [live]
  mock.getSecret = async () => live
  const write = spyOn(mock, 'putSecret')
  const retire = spyOn(mock, 'retireDataKey')
  const seal = spyOn(envelopes, 'sealValue').mockReturnValue(new Uint8Array([1]))
  try {
    await expect(run()).rejects.toThrow('space:default:TOKEN')
    expect(write).not.toHaveBeenCalled()
    expect(retire).not.toHaveBeenCalled()
  } finally {
    seal.mockRestore()
  }
})

test('rotation reports a caller-visible row left after two passes separately from other members', async () => {
  const { mock, run, secret } = await fixture()
  const rows = ['FIRST', 'SECOND', 'THIRD'].map((key) => secret(key, 'key-1', 1))
  let round = 0
  mock.listSecrets = async () => [rows[round]!]
  mock.getSecret = async () => rows[round]!
  mock.retireDataKey = async (id) => {
    if (id === 'key-2') return { retired: true, waiting: 0 }
    round++
    return { retired: false, waiting: 3 }
  }
  const result = await run()
  expect(result).toEqual({
    completed: ['space:default:FIRST', 'space:default:SECOND'],
    visible: 1,
    waiting: 2,
  })
  expect(rotationWarnings(result, 'config set')).toEqual([
    '1 visible secret is still on the old key; run config set again.',
    '2 secrets of other members are still on the old key; each moves when its owner next saves a config value.',
  ])
  expect(rotationWarnings({ visible: 2, waiting: 1 }, 'config set')).toEqual([
    '2 visible secrets are still on the old key; run config set again.',
    '1 secret of another member is still on the old key; it moves when its owner next saves a config value.',
  ])
})
