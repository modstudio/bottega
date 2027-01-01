import { expect, test } from 'bun:test'
import { shellCommand } from './sandbox-shell-command.ts'

test.each([
  ['', "''"],
  ['plain', 'plain'],
  ['two words', "'two words'"],
  ['$value', "'$value'"],
  ["it's", `'it'"'"'s'`],
])('quotes the shell word %j', (word, quoted) => {
  expect(shellCommand([word])).toBe(quoted)
})
