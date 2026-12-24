import { expect, test } from 'bun:test'
import { routeConfigName } from './config-name-routing.ts'

test('config names route registered settings by home and typed paths unchanged', () => {
  expect(routeConfigName('machine.browser_tools')).toEqual({
    kind: 'setting',
    key: 'machine.browser_tools',
    home: 'machine',
  })
  expect(routeConfigName('autonomy.preset', { space: true })).toEqual({
    kind: 'setting',
    key: 'autonomy.preset',
    home: 'space',
  })
  expect(routeConfigName('fixture/token')).toEqual({ kind: 'value', path: 'fixture/token' })
})

test('config name refusals use setting policy and reject machine paths', () => {
  expect(() => routeConfigName('unknown.setting')).toThrow('registered setting key families')
  expect(() => routeConfigName('unknown.setting')).toThrow('segments separated by /')
  expect(() => routeConfigName('fixture/INVALID')).toThrow('registered setting key')
  expect(() => routeConfigName('fixture/INVALID')).toThrow('lower-case slug segments')
  expect(() => routeConfigName('fixture/token', { machine: true })).toThrow(
    '--machine accepts setting keys, not value paths',
  )
})
