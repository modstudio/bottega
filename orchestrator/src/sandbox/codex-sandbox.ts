// concern: codex-sandbox
export type CodexSandboxRuling = {
  sandbox: 'read-only' | 'workspace-write'
  workspaceWriteNetworkAccess: boolean
}

/** Decide Codex's native sandbox separately from the srt/host outer seam. */
export function decideCodexSandbox(): CodexSandboxRuling {
  return {
    sandbox: 'workspace-write',
    workspaceWriteNetworkAccess: false,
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

export function codexAcpConfinementRefusal(
  harness: string,
  transport: string,
  sandbox: 'host' | 'srt',
): string | null {
  if (harness !== 'codex' || transport !== 'acp' || sandbox === 'srt') return null
  return 'Codex over ACP cannot be denied private reads outside SRT. Drop the ACP pin to use --transport cli, or name an agent that ACP runs inside SRT.'
}
