// concern: settings-machine-mcp-guard
/** Reads and scans exactly the MCP stores and placements owned by the renderer. */

import { existsSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { parse as parseToml } from '@decimalturn/toml-patch'
import { parse as parseYaml } from 'yaml'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  credentialArgumentIndexes,
  hasEnvironmentLaunchReference,
  hasMcpReference,
  holdsLiteralCredential,
  isLiteralBearer,
  launchStringsOf,
  MCP_CREDENTIAL_KEY_PATTERN,
} from '../mcp/mcp-credential-literal.ts'
import type { Project } from '../project/projects.ts'
import {
  type DeclaredMcpProject,
  declaredMcpHarnessStorePlan,
  declaredMcpPlacement,
  declaredMcpProjectsOf,
  type HarnessMcpStorePlan,
  type SelectedDeclaredMcpServers,
} from './settings-machine-declared-mcp.ts'

type ScannedHarnessMcpFinding = {
  code: 'mcp.harness-credential-literal' | 'mcp.harness-env-reference' | 'mcp.managed-name-shadowed'
  file: string
  server: string
  field: string
}

type UnreadableHarnessMcpFinding = {
  code: 'mcp.harness-store-unreadable'
  file: string
}

export type HarnessMcpFinding = ScannedHarnessMcpFinding | UnreadableHarnessMcpFinding

type JsonObject = Record<string, unknown>
type StoreRead =
  | { status: 'missing' }
  | { status: 'readable'; value: JsonObject }
  | { status: 'unreadable' }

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
  const commandArray = Array.isArray(config.command)
    ? config.command.filter((value): value is string => typeof value === 'string')
    : []
  const explicitArgs = Array.isArray(config.args)
    ? config.args.filter((value): value is string => typeof value === 'string')
    : null
  const args = explicitArgs ?? commandArray.slice(1)
  const argumentField = (index: number) =>
    explicitArgs
      ? `${prefix}.${server}.args[${index}]`
      : `${prefix}.${server}.command[${index + 1}]`
  for (const index of credentialArgumentIndexes(args)) {
    const value = args[index]!
    if (!hasMcpReference(value) && !hasEnvironmentLaunchReference(value)) {
      findings.push({
        code: 'mcp.harness-credential-literal',
        file,
        server,
        field: argumentField(index),
      })
    }
  }
  const launch = launchStringsOf(config)
  launch.forEach((value, index) => {
    if (!hasEnvironmentLaunchReference(value)) return
    findings.push({
      code: 'mcp.harness-env-reference',
      file,
      server,
      field:
        index === 0
          ? `${prefix}.${server}.${typeof config.cmd === 'string' ? 'cmd' : 'command'}`
          : argumentField(index - 1),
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

function readObject(path: string, format: 'json' | 'toml' | 'yaml'): StoreRead {
  if (!existsSync(path)) return { status: 'missing' }
  try {
    const source = readFileSync(path, 'utf8')
    return {
      status: 'readable',
      value: object(
        format === 'json'
          ? JSON.parse(source)
          : format === 'toml'
            ? parseToml(source)
            : parseYaml(source),
      ),
    }
  } catch {
    return { status: 'unreadable' }
  }
}

function unreadableFinding(path: string): UnreadableHarnessMcpFinding {
  return { code: 'mcp.harness-store-unreadable', file: path }
}

function claudeLocalServerNames(claude: StoreRead, checkout: string): string[] {
  if (claude.status !== 'readable') return []
  const projects = object(claude.value.projects)
  return Object.keys(object(object(projects[checkout]).mcpServers))
}

function scanPlannedStore(input: {
  path: string
  format: 'json' | 'toml' | 'yaml'
  prefix: string
  servers: (root: JsonObject) => unknown
  managed: ReadonlySet<string>
  expected: readonly string[]
}): HarnessMcpFinding[] {
  const store = readObject(input.path, input.format)
  if (store.status === 'unreadable') return [unreadableFinding(input.path)]
  if (store.status === 'missing') return []
  return scanScope({
    file: input.path,
    prefix: input.prefix,
    servers: input.servers(store.value),
    managed: input.managed,
    expected: new Set(input.expected),
  })
}

/** Scans every MCP store in the renderer's placement plan without exposing values. */
export function harnessMcpFindings(plan: HarnessMcpStorePlan): HarnessMcpFinding[] {
  const managed = new Set(plan.managedNames)
  const findings: HarnessMcpFinding[] = []
  const claude = readObject(plan.claude.path, 'json')
  if (claude.status === 'unreadable') findings.push(unreadableFinding(plan.claude.path))
  if (claude.status === 'readable') {
    findings.push(
      ...scanScope({
        file: plan.claude.path,
        prefix: 'mcpServers',
        servers: claude.value.mcpServers,
        managed,
        expected: new Set(plan.claude.topLevelNames),
      }),
    )
    for (const [projectPath, value] of Object.entries(object(claude.value.projects))) {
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
    if (project.status === 'unreadable') findings.push(unreadableFinding(path))
    if (project.status !== 'readable') continue
    const checkout = dirname(path)
    findings.push(
      ...scanScope({
        file: path,
        prefix: 'mcpServers',
        servers: project.value.mcpServers ?? project.value.servers,
        managed: new Set(plan.claude.projectNames[checkout] ?? []),
        expected: new Set(claudeLocalServerNames(claude, checkout)),
      }),
    )
  }
  findings.push(
    ...scanPlannedStore({
      path: plan.codex.path,
      format: 'toml',
      prefix: 'mcp_servers',
      servers: (root) => root.mcp_servers,
      managed,
      expected: plan.codex.names,
    }),
  )
  findings.push(
    ...scanPlannedStore({
      path: plan.goose.path,
      format: 'yaml',
      prefix: 'extensions',
      servers: (root) => root.extensions,
      managed,
      expected: plan.goose.names,
    }),
  )
  for (const store of plan.checkouts) {
    findings.push(
      ...scanPlannedStore({
        path: store.path,
        format: store.harness === 'grok' ? 'toml' : 'json',
        prefix: store.harness === 'grok' ? 'mcp_servers' : 'mcp.servers',
        servers: (root) => (store.harness === 'grok' ? root.mcp_servers : object(root.mcp).servers),
        managed,
        expected: store.names,
      }),
    )
  }
  return findings
}

export function harnessMcpFindingDetail(finding: HarnessMcpFinding): string {
  if (finding.code === 'mcp.harness-store-unreadable') {
    return `file ${finding.file} could not be scanned; fix the file so the check can run`
  }
  const detail = `file ${finding.file} server ${finding.server} field ${finding.field}`
  return finding.code === 'mcp.managed-name-shadowed'
    ? `${detail}; run ${PLATFORM_SLUG} machine settings apply`
    : detail
}

export function declaredMcpGuardFindings(
  environment: NodeJS.ProcessEnv,
  projects: readonly DeclaredMcpProject[],
  selection?: SelectedDeclaredMcpServers,
): HarnessMcpFinding[] {
  const placement = declaredMcpPlacement(projects, undefined, selection)
  return harnessMcpFindings(declaredMcpHarnessStorePlan(environment, placement))
}

export function registeredMcpGuardLines(
  environment: NodeJS.ProcessEnv,
  projects: readonly Project[],
): string[] {
  return declaredMcpGuardFindings(environment, declaredMcpProjectsOf(projects)).map(
    (finding) => `WARNING ${finding.code} ${harnessMcpFindingDetail(finding)}`,
  )
}
