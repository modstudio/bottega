import { expect, test } from 'bun:test'
import { setDoc } from './docs.ts'

test('owned canon stores delivery from its user-canon tier', async () => {
  const owner = '01990000-0000-7000-8000-000000000092'
  const entry = await setDoc({
    scope: 'canon',
    subject: null,
    owner,
    slug: 'AGENTS.md',
    title: 'Personal instructions',
    body: 'Personal instructions.\n',
    reason: 'prove entry delivery',
    allowCanonBootstrap: true,
  })
  const reference = await setDoc({
    scope: 'canon',
    subject: null,
    owner,
    slug: '.agents/reference/servers.md',
    title: 'Servers',
    body: '---\ndescription: Servers\n---\n\n# Servers\n',
    reason: 'prove reference delivery',
  })
  expect(entry.delivery).toBe('inject')
  expect(reference.delivery).toBe('demand')
})
