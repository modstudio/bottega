import { expect, test } from 'bun:test'
import type { DocOwnerReport } from './record-doc-owner-report.ts'
import { decideDocOwnerCheck } from './record-doctor-doc-owners.ts'

const settings = { scope: 'settings', subject: null, owner: 'u1', slug: 'machine' }
const report = (overrides: Partial<DocOwnerReport>): DocOwnerReport => ({
  hosted: [],
  localDocs: 0,
  localChanges: [],
  localUndetermined: [],
  ...overrides,
})

test('passes when no project-less doc sits outside the personal space', () => {
  expect(
    decideDocOwnerCheck(
      report({
        hosted: [
          { spaceId: 'p', slug: 'me', personal: true, projectLess: [settings] },
          { spaceId: 'a', slug: 'alpha', personal: false, projectLess: [] },
        ],
      }),
    ).status,
  ).toBe('pass')
})

test('fails naming each project-less doc by address and the report command', () => {
  const check = decideDocOwnerCheck(
    report({
      hosted: [{ spaceId: 'a', slug: 'alpha', personal: false, projectLess: [settings] }],
      localChanges: [{ address: { ...settings, slug: 'cached' }, stored: 'a', owner: 'p' }],
    }),
  )
  expect(check.status).toBe('fail')
  expect(check.detail).toContain('alpha: settings/-/machine')
  expect(check.detail).toContain('local cache, stored in a: settings/-/cached')
  expect(check.detail).toContain('record doc-owners')
})

test('an unreadable space fails rather than counting as clean', () => {
  const check = decideDocOwnerCheck(
    report({ hosted: [{ spaceId: 'a', slug: 'alpha', personal: false, failure: 'forbidden' }] }),
  )
  expect(check.status).toBe('fail')
  expect(check.detail).toContain('alpha: could not be read: forbidden')
})

test('a local row of any doc stored outside its owner space fails, a row with no space does not', () => {
  const check = decideDocOwnerCheck(
    report({
      localChanges: [
        {
          address: { scope: 'canon', subject: 'ghost', owner: null, slug: 'rule' },
          stored: 'a',
          owner: 'p',
        },
        { address: settings, stored: null, owner: 'p' },
      ],
    }),
  )
  expect(check.status).toBe('fail')
  expect(check.detail).toContain('local cache, stored in a: canon/ghost/rule')
  expect(check.detail).not.toContain('settings/-/machine')
})
