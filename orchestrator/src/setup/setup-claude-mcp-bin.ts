// concern: setup-claude-mcp-bin
/** Resolves the real Claude executable used only for setup-owned MCP management. */

import { accessSync, constants, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { claudeSigninPaths } from './claude-signin.ts'

export type ClaudePathDirectoryFact = {
  realDirectory: string | null
  executable: boolean
}

/** Choose the first real Claude on PATH only when setup initially found its sign-in wrapper. */
export function decideSetupClaudeMcpBin(input: {
  resolvedBin: string | null
  resolvedDirectory: string | null
  wrapperDirectory: string
  pathDirectories: readonly ClaudePathDirectoryFact[]
}): string | null {
  if (!input.resolvedBin || input.resolvedDirectory !== input.wrapperDirectory) {
    return input.resolvedBin
  }
  const candidate = input.pathDirectories.find(
    (directory) =>
      directory.executable &&
      directory.realDirectory !== null &&
      directory.realDirectory !== input.wrapperDirectory,
  )
  return candidate?.realDirectory
    ? join(candidate.realDirectory, 'claude')
    : input.resolvedBin
}

function realDirectory(path: string): string | null {
  try {
    return realpathSync(path)
  } catch {
    return null
  }
}

function pathDirectoryFacts(pathValue: string | undefined): ClaudePathDirectoryFact[] {
  return (pathValue ?? '').split(':').map((directory) => {
    const canonical = realDirectory(resolve(directory || '.'))
    if (!canonical) return { realDirectory: null, executable: false }
    try {
      accessSync(join(canonical, 'claude'), constants.X_OK)
      return { realDirectory: canonical, executable: true }
    } catch {
      return { realDirectory: canonical, executable: false }
    }
  })
}

/** Gather filesystem facts once, then select setup's Claude MCP executable. */
export function resolveSetupClaudeMcpBin(
  resolvedBin: string | null,
  environment: Record<string, string | undefined> = process.env,
): string | null {
  if (!resolvedBin) return null
  const wrapperDirectory = claudeSigninPaths(environment).binDirectory
  const canonicalWrapper = realDirectory(wrapperDirectory) ?? resolve(wrapperDirectory)
  return decideSetupClaudeMcpBin({
    resolvedBin,
    resolvedDirectory: realDirectory(dirname(resolvedBin)) ?? resolve(dirname(resolvedBin)),
    wrapperDirectory: canonicalWrapper,
    pathDirectories: pathDirectoryFacts(environment.PATH),
  })
}
