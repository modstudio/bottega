import { afterEach, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { installRefusalPass, type RefusalPass, refusalPass } from './refusal-pass-port.ts'

afterEach(() => installRefusalPass(null))

test('with nothing installed the pass is false and the remedy names the binary', () => {
  expect(refusalPass().pass('any.code', { kind: 'task', id: 'DEV-1' })).toBe(false)
  const remedy = refusalPass().remedy('any.code')
  expect(remedy.kind).toBe('edit')
  expect(remedy.text).toContain(`${PLATFORM_SLUG} --override`)
})

test('an installed pass is returned and then cleared with null', () => {
  const installedPass: RefusalPass = {
    pass: () => true,
    remedy: () => ({ kind: 'edit', text: 'x' }),
  }
  installRefusalPass(installedPass)
  expect(refusalPass()).toBe(installedPass)
  installRefusalPass(null)
  expect(refusalPass()).not.toBe(installedPass)
  expect(refusalPass().pass('c', { kind: 'k', id: 'i' })).toBe(false)
})
