import { afterEach, beforeEach, expect, test } from 'bun:test'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startBoundedSync } from '../../../shared/bounded-process.ts'
import { readOrCreateSshMachineKey, readOwnSshHostKey } from './ssh-machine-key.ts'

let home: string
let privatePath: string
let publicPath: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ssh-machine-key-'))
  mkdirSync(join(home, '.ssh'), { mode: 0o700 })
  privatePath = join(home, '.ssh', 'machines_ed25519')
  publicPath = `${privatePath}.pub`
})

afterEach(() => rmSync(home, { recursive: true, force: true }))

function createKey(path: string, label: string): string {
  const result = startBoundedSync(
    ['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', label, '-f', path],
    { budget: 'setup-command' },
  )
  expect(result.exitCode).toBe(0)
  return readFileSync(`${path}.pub`, 'utf8').trim().split(' ').slice(0, 2).join(' ')
}

test.each(['machines:mac-studio', 'a label with spaces', ''])(
  'a real key labelled %p is read as its type and key alone',
  (label) => {
    const key = createKey(privatePath, label)
    expect(readOrCreateSshMachineKey({ HOME: home })).toBe(key)
    expect(readOwnSshHostKey(publicPath)).toBe(key)
  },
)

test('a machine without a key creates one that reads back the same', () => {
  const created = readOrCreateSshMachineKey({ HOME: home })
  expect(created).toMatch(/^ssh-ed25519 \S+$/)
  expect(readOrCreateSshMachineKey({ HOME: home })).toBe(created)
})

test('a public key from another pair is refused', () => {
  createKey(privatePath, 'machines:one')
  const other = join(home, 'other')
  createKey(other, 'machines:one')
  copyFileSync(`${other}.pub`, publicPath)
  expect(() => readOrCreateSshMachineKey({ HOME: home })).toThrow('the public key does not match')
})

test.each(['two keys', 'options before the key', 'another key type'])('%s is refused', (shape) => {
  const key = createKey(privatePath, '')
  const content = {
    'two keys': `${key}\n${key}\n`,
    'options before the key': `command="true" ${key}\n`,
    'another key type': key.replace('ssh-ed25519', 'ssh-rsa'),
  }[shape]!
  writeFileSync(publicPath, content)
  expect(() => readOwnSshHostKey(publicPath)).toThrow('expected one safe ed25519 public key')
})
