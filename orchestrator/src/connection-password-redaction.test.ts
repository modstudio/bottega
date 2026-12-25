import { expect, test } from 'bun:test'
import { redactConnectionPasswords } from './connection-password-redaction.ts'

test('redacts inline and separately reported connection passwords', () => {
  const url = 'postgres://record_actor:secret-value@record.example/db'
  expect(redactConnectionPasswords(`could not connect to ${url}: secret-value`, [url])).toBe(
    'could not connect to postgres://record_actor:***@record.example/db: ***',
  )
})

test('redacts encoded and percent-decoded connection passwords', () => {
  const url = 'postgres://record_actor:secret%2Fvalue@record.example/db'
  expect(redactConnectionPasswords('secret%2Fvalue and secret/value', [url])).toBe('*** and ***')
})
