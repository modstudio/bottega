import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CONFIG_HOME_ENV } from '../../../shared/config-directory.ts'
import { LOCAL_BROWSER_HOST, recipeBrowserHost } from './recipe-browser-host.ts'

test('recipe browser host is the stored machine short name', () => {
  const root = mkdtempSync(join(tmpdir(), 'recipe-browser-host-'))
  try {
    mkdirSync(root, { recursive: true })
    writeFileSync(join(root, 'machine.toml'), '[machine]\nshort_name = "hetzner"\n')
    expect(recipeBrowserHost({ [CONFIG_HOME_ENV]: root })).toBe('hetzner')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a machine without a stored short name serves on the local host', () => {
  const root = mkdtempSync(join(tmpdir(), 'recipe-browser-host-'))
  try {
    expect(recipeBrowserHost({ [CONFIG_HOME_ENV]: root })).toBe(LOCAL_BROWSER_HOST)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
