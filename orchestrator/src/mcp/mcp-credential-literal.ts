// concern: mcp-credential-literal
/** Pure decisions for recognizing literal credentials and environment references in MCP values. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { McpConfigReadResult, McpServerConfig } from './mcp-probe.ts'

export const MCP_CREDENTIAL_KEY_PATTERN = /AUTH|TOKEN|SECRET|KEY|PASSWORD|CREDENTIAL|COOKIE/i

const MCP_REFERENCE_PATTERN = /\$\{[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}/
const CREDENTIAL_SCHEME_PATTERN = '(?:Bearer|Basic|Token)'
const REFERENCE_PREFIX_PATTERN = new RegExp(`^${CREDENTIAL_SCHEME_PATTERN}$`, 'i')

export type McpCredentialFinding = {
  server: string
  key: string
  where: 'header' | 'env'
}

export function hasMcpReference(value: string): boolean {
  return MCP_REFERENCE_PATTERN.test(value)
}

function countMcpReferences(value: string): number {
  return value.match(new RegExp(MCP_REFERENCE_PATTERN.source, 'g'))?.length ?? 0
}

export function holdsLiteralCredential(key: string, value: string): boolean {
  if (!MCP_CREDENTIAL_KEY_PATTERN.test(key) || !value.trim()) return false
  const references = countMcpReferences(value)
  const remaining = value.replace(new RegExp(MCP_REFERENCE_PATTERN.source, 'g'), '')
  if (references === 0) return true
  const trimmed = remaining.trim()
  return trimmed !== '' && !REFERENCE_PREFIX_PATTERN.test(trimmed)
}

export function literalCredentialFindings(
  servers: Record<string, McpServerConfig>,
): McpCredentialFinding[] {
  const findings: McpCredentialFinding[] = []
  for (const [server, config] of Object.entries(servers)) {
    for (const [key, value] of Object.entries(config.headers ?? {})) {
      if (holdsLiteralCredential(key, value)) findings.push({ server, key, where: 'header' })
    }
    for (const [key, value] of Object.entries(config.env ?? {})) {
      if (holdsLiteralCredential(key, value)) findings.push({ server, key, where: 'env' })
    }
  }
  return findings
}

export function literalCredentialLines(
  project: string,
  findings: McpCredentialFinding[],
): string[] {
  return findings.map(({ server, key, where }) => {
    const remedy =
      where === 'header'
        ? `store the value with ${PLATFORM_SLUG} config set <path>, then serve it from a headersHelper`
        : `store the value with ${PLATFORM_SLUG} config set <path>, then launch the server's command through ${PLATFORM_SLUG} config run --path <path> -- <command>`
    return `project ${project} MCP server ${server} holds a literal credential in ${where} ${key}; ${remedy}`
  })
}

export function credentialLinesFromRead(project: string, read: McpConfigReadResult): string[] {
  if (read.ok) return literalCredentialLines(project, literalCredentialFindings(read.config))
  if (read.reason === 'missing') return []
  return [
    `project ${project} .mcp.json at ${read.path} could not be scanned for literal credentials (${read.reason}); fix the file so the check can run`,
  ]
}

export function hasEnvironmentLaunchReference(value: string): boolean {
  return /(?:^|[\\/])mcp-run(?:$|\s)|(?:^|[^A-Za-z0-9_.-])\.env(?:$|[.\\/\s])/i.test(value)
}

/** Normalize the launch strings accepted by the interactive harness stores. */
export function launchStringsOf(serverConfig: unknown): string[] {
  const config =
    serverConfig && typeof serverConfig === 'object' && !Array.isArray(serverConfig)
      ? (serverConfig as Record<string, unknown>)
      : {}
  const commandArray = Array.isArray(config.command)
    ? config.command.filter((value): value is string => typeof value === 'string')
    : []
  const command =
    typeof config.command === 'string'
      ? config.command
      : typeof config.cmd === 'string'
        ? config.cmd
        : commandArray[0]
  const args = Array.isArray(config.args)
    ? config.args.filter((value): value is string => typeof value === 'string')
    : commandArray.slice(1)
  return [...(command === undefined ? [] : [command]), ...args]
}

export function isLiteralBearer(value: string): boolean {
  return (
    new RegExp(`^\\s*${CREDENTIAL_SCHEME_PATTERN}\\s+\\S+`, 'i').test(value) &&
    !hasMcpReference(value)
  )
}

function isTokenLikeValue(value: string): boolean {
  if (hasMcpReference(value) || hasEnvironmentLaunchReference(value)) return false
  if (isLiteralBearer(value)) return true
  if (/[\\/]/.test(value)) return false
  return /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/.test(value)
}

export function credentialArgumentIndexes(args: readonly string[]): Set<number> {
  const indexes = new Set<number>()
  const credentialFlag = /^--?(?:api[-_]?key|auth|authorization|credential|password|secret|token)$/i
  const credentialAssignment =
    /^--?(?:api[-_]?key|auth|authorization|credential|password|secret|token)=.+/i
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index]!
    if (isTokenLikeValue(value) || credentialAssignment.test(value)) indexes.add(index)
    if (credentialFlag.test(value) && index + 1 < args.length) indexes.add(index + 1)
  }
  return indexes
}
