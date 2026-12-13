// concern: mcp-credential-literal
/** Identifies credential values that a project MCP declaration stores literally. */

import { existsSync, readFileSync } from 'node:fs'
import { parse as parseToml } from '@decimalturn/toml-patch'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { McpConfigReadResult, McpServerConfig } from './mcp-probe.ts'

export const MCP_CREDENTIAL_KEY_PATTERN = /AUTH|TOKEN|SECRET|KEY|PASSWORD|CREDENTIAL|COOKIE/i

const MCP_REFERENCE_PATTERN = /\$\{[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}/g
const REFERENCE_PREFIX_PATTERN = /^(?:Bearer|Basic|Token)$/i

export type McpCredentialFinding = {
  server: string
  key: string
  where: 'header' | 'env'
}

export type HarnessMcpStorePlan = {
  managedNames: string[]
  claude: {
    path: string
    topLevelNames: string[]
    projectNames: Record<string, string[]>
  }
  projectFiles: string[]
  codex: { path: string; names: string[] }
}

export type HarnessMcpFinding = {
  code: 'mcp.harness-credential-literal' | 'mcp.harness-env-reference' | 'mcp.managed-name-shadowed'
  file: string
  server: string
  field: string
}

function holdsLiteralCredential(key: string, value: string): boolean {
  if (!MCP_CREDENTIAL_KEY_PATTERN.test(key) || !value.trim()) return false
  let references = 0
  const remaining = value.replace(MCP_REFERENCE_PATTERN, () => {
    references += 1
    return ''
  })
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

type JsonObject = Record<string, unknown>

function object(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : {}
}

function strings(value: unknown): Record<string, string> {
  return Object.fromEntries(
    Object.entries(object(value)).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  )
}

function hasEnvironmentLaunchReference(value: string): boolean {
  return /(?:^|[\\/])mcp-run(?:$|\s)|(?:^|[\\/])\.env(?:$|[.\\/\s])/i.test(value)
}

function hasMcpReference(value: string): boolean {
  return /\$\{[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}/.test(value)
}

function isLiteralBearer(value: string): boolean {
  return /^\s*(?:Bearer|Basic|Token)\s+\S+/i.test(value) && !hasMcpReference(value)
}

function isTokenLikeValue(value: string): boolean {
  if (hasMcpReference(value) || hasEnvironmentLaunchReference(value)) return false
  if (isLiteralBearer(value)) return true
  if (/^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/.test(value)) return true
  return value.length >= 20 && /^[A-Za-z0-9_+/=-]+$/.test(value)
}

function credentialArgumentIndexes(args: readonly string[]): Set<number> {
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

function scanHeaders(
  file: string,
  server: string,
  prefix: string,
  config: JsonObject,
): HarnessMcpFinding[] {
  const findings: HarnessMcpFinding[] = []
  for (const [headerField, headers] of [
    ['headers', strings(config.headers)],
    ['http_headers', strings(config.http_headers)],
  ] as const) {
    for (const [key, value] of Object.entries(headers)) {
      const field = `${prefix}.${server}.${headerField}.${key}`
      if (MCP_CREDENTIAL_KEY_PATTERN.test(key) && hasMcpReference(value)) {
        findings.push({ code: 'mcp.harness-env-reference', file, server, field })
      } else if (holdsLiteralCredential(key, value) || isLiteralBearer(value)) {
        findings.push({ code: 'mcp.harness-credential-literal', file, server, field })
      }
    }
  }
  return findings
}

function scanServer(
  file: string,
  server: string,
  prefix: string,
  raw: unknown,
): HarnessMcpFinding[] {
  const config = object(raw)
  const findings = scanHeaders(file, server, prefix, config)
  for (const [key, value] of Object.entries(strings(config.env))) {
    if (holdsLiteralCredential(key, value) || isLiteralBearer(value)) {
      findings.push({
        code: 'mcp.harness-credential-literal',
        file,
        server,
        field: `${prefix}.${server}.env.${key}`,
      })
    }
  }
  const args = Array.isArray(config.args)
    ? config.args.filter((value): value is string => typeof value === 'string')
    : []
  for (const index of credentialArgumentIndexes(args)) {
    const value = args[index]!
    if (!hasMcpReference(value) && !hasEnvironmentLaunchReference(value)) {
      findings.push({
        code: 'mcp.harness-credential-literal',
        file,
        server,
        field: `${prefix}.${server}.args[${index}]`,
      })
    }
  }
  const launch = [typeof config.command === 'string' ? config.command : '', ...args]
  launch.forEach((value, index) => {
    if (!hasEnvironmentLaunchReference(value)) return
    findings.push({
      code: 'mcp.harness-env-reference',
      file,
      server,
      field: index === 0 ? `${prefix}.${server}.command` : `${prefix}.${server}.args[${index - 1}]`,
    })
  })
  return findings
}

function scanScope(input: {
  file: string
  prefix: string
  servers: unknown
  managed: ReadonlySet<string>
  expected: ReadonlySet<string>
}): HarnessMcpFinding[] {
  return Object.entries(object(input.servers)).flatMap(([server, config]) => {
    const findings = scanServer(input.file, server, input.prefix, config)
    if (input.managed.has(server) && !input.expected.has(server)) {
      findings.unshift({
        code: 'mcp.managed-name-shadowed',
        file: input.file,
        server,
        field: `${input.prefix}.${server}`,
      })
    }
    return findings
  })
}

function readObject(path: string, format: 'json' | 'toml'): JsonObject | null {
  if (!existsSync(path)) return null
  try {
    const source = readFileSync(path, 'utf8')
    return object(format === 'json' ? JSON.parse(source) : parseToml(source))
  } catch {
    return null
  }
}

/** Scans every MCP store in the renderer's placement plan without exposing values. */
export function harnessMcpFindings(plan: HarnessMcpStorePlan): HarnessMcpFinding[] {
  const managed = new Set(plan.managedNames)
  const findings: HarnessMcpFinding[] = []
  const claude = readObject(plan.claude.path, 'json')
  if (claude) {
    findings.push(
      ...scanScope({
        file: plan.claude.path,
        prefix: 'mcpServers',
        servers: claude.mcpServers,
        managed,
        expected: new Set(plan.claude.topLevelNames),
      }),
    )
    for (const [projectPath, value] of Object.entries(object(claude.projects))) {
      findings.push(
        ...scanScope({
          file: plan.claude.path,
          prefix: `projects.${projectPath}.mcpServers`,
          servers: object(value).mcpServers,
          managed,
          expected: new Set(plan.claude.projectNames[projectPath] ?? []),
        }),
      )
    }
  }
  for (const path of plan.projectFiles) {
    const project = readObject(path, 'json')
    if (!project) continue
    findings.push(
      ...scanScope({
        file: path,
        prefix: 'mcpServers',
        servers: project.mcpServers ?? project.servers,
        managed,
        expected: new Set(),
      }),
    )
  }
  const codex = readObject(plan.codex.path, 'toml')
  if (codex) {
    findings.push(
      ...scanScope({
        file: plan.codex.path,
        prefix: 'mcp_servers',
        servers: codex.mcp_servers,
        managed,
        expected: new Set(plan.codex.names),
      }),
    )
  }
  return findings
}

export function harnessMcpFindingLine(finding: HarnessMcpFinding): string {
  return `${finding.code} file ${finding.file} server ${finding.server} field ${finding.field}`
}
