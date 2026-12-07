import { expect, test } from 'bun:test'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeGooseProviderConfig } from './transport-acp.ts'

test('goose provider config replaces a file symlink without changing its target', () => {
  const root = mkdtempSync(join(tmpdir(), 'goose-provider-file-link-'))
  try {
    const configHome = join(root, 'config')
    const providerDirectory = join(configHome, 'goose', 'custom_providers')
    const target = join(root, 'target.json')
    mkdirSync(providerDirectory, { recursive: true })
    writeFileSync(target, 'target content')
    const providerPath = join(providerDirectory, 'fixture.json')
    symlinkSync(target, providerPath)

    writeGooseProviderConfig(configHome, { name: 'fixture', content: 'provider content' })

    expect(readFileSync(target, 'utf8')).toBe('target content')
    expect(lstatSync(providerPath).isSymbolicLink()).toBe(false)
    expect(readFileSync(providerPath, 'utf8')).toBe('provider content')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('goose provider config refuses a symlinked directory without writing through it', () => {
  const root = mkdtempSync(join(tmpdir(), 'goose-provider-directory-link-'))
  try {
    const configHome = join(root, 'config')
    const target = join(root, 'target')
    mkdirSync(configHome)
    mkdirSync(target)
    symlinkSync(target, join(configHome, 'goose'))

    expect(() =>
      writeGooseProviderConfig(configHome, { name: 'fixture', content: 'provider content' }),
    ).toThrow(`goose provider refusal: ${join(configHome, 'goose')} is a symlink or non-directory`)
    expect(lstatSync(join(target, 'custom_providers'), { throwIfNoEntry: false })).toBeUndefined()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
