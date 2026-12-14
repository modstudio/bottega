// concern: git-info-exclude
/** Keeps machine-local files out of checkout status without changing tracked project files. */

import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { gitAt } from '../../../shared/git.ts'
import { nulPathListArgs } from '../../../shared/git-path-list.ts'

export const MCP_CHECKOUT_CONFIG_PATHS = ['.grok/config.toml', 'opencode.json'] as const

export function trackedCheckoutPath(checkout: string, path: string): boolean {
  return gitAt(checkout, nulPathListArgs(['ls-files', '--error-unmatch', '--', path])).code === 0
}

export function addGitInfoExcludes(checkout: string, paths: readonly string[]): string {
  const result = gitAt(checkout, ['rev-parse', '--git-path', 'info/exclude'])
  if (result.code !== 0)
    throw new Error(
      `cannot locate git info/exclude for ${checkout}; run git -C ${JSON.stringify(checkout)} rev-parse --git-path info/exclude`,
    )
  const exclude = resolve(checkout, result.stdout.trim())
  const existing = existsSync(exclude) ? readFileSync(exclude, 'utf8') : ''
  const present = new Set(existing.split('\n'))
  const missing = paths.filter((path) => !present.has(path))
  if (missing.length)
    appendFileSync(
      exclude,
      `${existing && !existing.endsWith('\n') ? '\n' : ''}${missing.join('\n')}\n`,
    )
  return exclude
}
