// concern: codex-sandbox
import { isWritingAcpRun, selectReadonlySandboxKind } from './sandbox.ts'

export type CodexSandboxRuling = {
  sandbox: 'read-only' | 'workspace-write'
  networkEnabled: boolean
}

export type CodexLaunchPermissions = CodexSandboxRuling & {
  denyReadPaths?: readonly string[]
}

/** Decide Codex's native sandbox separately from the srt/host outer seam. */
export function decideCodexSandbox(): CodexSandboxRuling {
  return {
    sandbox: 'workspace-write',
    networkEnabled: false,
  }
}

/** Writable roots implied by the native Codex sandbox ruling and launch facts. */
export function codexWritableRoots(
  sandbox: CodexSandboxRuling['sandbox'] | 'danger-full-access',
  cwd: string,
  extraRoots: string[],
  tmpDir: string | undefined,
): string[] | null {
  if (sandbox !== 'workspace-write') return null
  return [...new Set([cwd, ...extraRoots, '/tmp', tmpDir ?? '/tmp'])]
}

/**
 * Whether a Codex launch uses --approve-for-me instead of -s. Mutually
 * exclusive with --sandbox; implies workspace-write. Does not select
 * danger-full-access and does not turn native network on.
 */
export function codexLaunchUsesApproveForMe(input: {
  mcp: boolean | undefined
  sandbox: CodexSandboxRuling['sandbox'] | 'danger-full-access'
  repository: boolean | undefined
}): boolean {
  return Boolean(input.mcp || (input.repository && input.sandbox === 'workspace-write'))
}

export function codexPermissionArgs(input: {
  profileName: string
  sandbox: CodexSandboxRuling['sandbox']
  writableRoots: readonly string[]
  denyRead: readonly string[]
  networkEnabled: boolean
  excludeTempWrites: boolean
}): string[] {
  const filesystem = new Map<string, 'read' | 'write' | 'deny'>()
  if (input.excludeTempWrites) {
    filesystem.set(':slash_tmp', 'read')
    filesystem.set(':tmpdir', 'read')
  }
  for (const path of input.writableRoots) filesystem.set(path, 'write')
  for (const path of input.denyRead) filesystem.set(path, 'deny')

  const entries = [...filesystem].map(
    ([path, access]) => `${JSON.stringify(path).replaceAll('\x7f', '\\u007f')}="${access}"`,
  )
  const profile = `permissions.${input.profileName}`
  const parent = input.sandbox === 'workspace-write' ? ':workspace' : ':read-only'
  return [
    '-c',
    `default_permissions="${input.profileName}"`,
    '-c',
    `${profile}.extends="${parent}"`,
    '-c',
    `${profile}.filesystem={${entries.join(',')}}`,
    '-c',
    `${profile}.network={enabled=${input.networkEnabled}}`,
  ]
}

/** Refuse Codex ACP when the worker would run without SRT read denials. */
export function codexAcpConfinementRefusal(input: {
  agent: string
  harness: string
  transport: 'cli' | 'acp'
  readsRepo: boolean
  writesRepo: boolean
  projectPresent: boolean
  override?: string
}): string | null {
  if (input.harness !== 'codex' || input.transport !== 'acp') return null
  // Writing ACP requires SRT and refuses missing roots or a host override.
  if (isWritingAcpRun(input.transport, input.writesRepo)) return null
  const kind = selectReadonlySandboxKind({ ...input, worktreePresent: true })
  if (kind.sandbox === 'srt') return null
  return 'Codex over ACP cannot be denied private reads outside SRT. Drop the ACP pin to use --transport cli, or name an agent that ACP runs inside SRT.'
}
