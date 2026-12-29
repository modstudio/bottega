import { expect, spyOn, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { TrustLogKey } from '../../../shared/trust-log.ts'
import { approveAndWrap, unanchoredApprovalNotice } from './machine-join.ts'
import * as machineTrust from './machine-trust.ts'

test('unanchored approval names the terminal anchor command', () => {
  expect(unanchoredApprovalNotice('fixture')).toBe(
    `space fixture is not anchored; run \`${PLATFORM_SLUG} machine anchor --space fixture\` from your own terminal`,
  )
})

test('machine approval forwards the trust warnings to the warning port', async () => {
  const warnings = [
    '1 visible secret is still on the old key.',
    '2 secrets of other members are still on the old key.',
  ]
  const trust = spyOn(machineTrust, 'trustMachine').mockResolvedValue({ added: 1, warnings })
  try {
    const joiner: TrustLogKey = {
      keyId: 'joining-key',
      publicKey: Uint8Array.of(1),
      signingPublicKey: Uint8Array.of(2),
      label: 'joining machine',
    }
    const own = { ...joiner, keyId: 'approving-key' }
    const printed: string[] = []
    await approveAndWrap(joiner, own, { spaceId: 'fixture-space', slug: 'fixture' }, null, {
      client: {} as never,
      env: {},
      warn: (line) => printed.push(line),
    })
    expect(printed).toEqual(warnings)
  } finally {
    trust.mockRestore()
  }
})
