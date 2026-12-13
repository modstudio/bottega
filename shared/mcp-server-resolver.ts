// concern: mcp-server-resolver
/** Pure MCP declaration validation and config-path resolution. Must not know a config store. */

import { PLATFORM_SLUG } from './brand.ts'
import { parseConfigPath } from './config-store.ts'

type McpHeaderDeclaration = {
  path: string
  scheme?: 'Bearer'
}

type McpEnvironmentDeclaration = {
  path: string
}

type McpServerDeclarationBase = {
  name: string
  headers: Record<string, McpHeaderDeclaration>
  sessions: 'project' | 'all'
}

type McpHttpServerDeclaration = McpServerDeclarationBase & {
  kind: 'http'
  url: string
}

type McpStdioServerDeclaration = McpServerDeclarationBase & {
  kind: 'stdio'
  command: string
  args: string[]
  env?: Record<string, McpEnvironmentDeclaration>
}

export type McpServerDeclaration = McpHttpServerDeclaration | McpStdioServerDeclaration

export type McpServerResolution =
  | {
      kind: 'resolved'
      launch:
        | {
            kind: 'http'
            url: string
            headers: Record<string, string>
            secretPaths: string[]
            auth?: { header: string; path: string }
          }
        | { kind: 'stdio'; command: string; args: string[]; env: Record<string, string> }
    }
  | { kind: 'refused'; message: string; path?: string }

export type McpConfigRead = (path: string) => Promise<string | undefined>

const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function configPathProblem(value: unknown, location: string): string | null {
  if (typeof value !== 'string') return `${location} must be a config path`
  try {
    parseConfigPath(value)
    return null
  } catch {
    return `${location} must have two or three lower-case slug segments`
  }
}

function headerProblems(value: unknown, location: string): string[] {
  const headers = record(value)
  if (!headers) return [`${location} must be a map from header names to config references`]
  const problems: string[] = []
  for (const [name, candidate] of Object.entries(headers)) {
    const header = record(candidate)
    if (!HEADER_NAME.test(name))
      problems.push(`${location} header ${JSON.stringify(name)} is invalid`)
    if (!header) {
      problems.push(`${location}.${name} must be an object`)
      continue
    }
    const unknown = Object.keys(header).filter((key) => key !== 'path' && key !== 'scheme')
    if (unknown.length)
      problems.push(`${location}.${name} has unknown keys: ${unknown.sort().join(', ')}`)
    const pathProblem = configPathProblem(header.path, `${location}.${name}.path`)
    if (pathProblem) problems.push(pathProblem)
    if (header.scheme !== undefined && header.scheme !== 'Bearer')
      problems.push(`${location}.${name}.scheme must be Bearer when present`)
  }
  return problems
}

function environmentProblems(value: unknown, location: string): string[] {
  if (value === undefined) return []
  const environment = record(value)
  if (!environment) return [`${location} must be a map from variable names to config references`]
  const problems: string[] = []
  for (const [name, candidate] of Object.entries(environment)) {
    const reference = record(candidate)
    if (!ENVIRONMENT_NAME.test(name))
      problems.push(`${location} variable ${JSON.stringify(name)} is invalid`)
    if (!reference) {
      problems.push(`${location}.${name} must be an object`)
      continue
    }
    const unknown = Object.keys(reference).filter((key) => key !== 'path')
    if (unknown.length)
      problems.push(`${location}.${name} has unknown keys: ${unknown.sort().join(', ')}`)
    const pathProblem = configPathProblem(reference.path, `${location}.${name}.path`)
    if (pathProblem) problems.push(pathProblem)
  }
  return problems
}

function declarationProblems(value: unknown, index: number): string[] {
  const location = `mcp.servers.${index}`
  const declaration = record(value)
  if (!declaration) return [`${location} must be an object`]
  const common = new Set(['name', 'kind', 'headers', 'sessions'])
  const allowed = new Set([
    ...common,
    ...(declaration.kind === 'http'
      ? ['url']
      : declaration.kind === 'stdio'
        ? ['command', 'args', 'env']
        : []),
  ])
  const problems: string[] = []
  const unknown = Object.keys(declaration).filter((key) => !allowed.has(key))
  if (unknown.length) problems.push(`${location} has unknown keys: ${unknown.sort().join(', ')}`)
  if (typeof declaration.name !== 'string' || !SERVER_NAME.test(declaration.name))
    problems.push(`${location}.name must be a plain non-empty server name`)
  if (declaration.kind !== 'http' && declaration.kind !== 'stdio')
    problems.push(`${location}.kind must be http or stdio`)
  if (declaration.sessions !== 'project' && declaration.sessions !== 'all')
    problems.push(`${location}.sessions must be project or all`)
  problems.push(...headerProblems(declaration.headers, `${location}.headers`))
  problems.push(...transportProblems(declaration, location))
  return problems
}

function transportProblems(declaration: Record<string, unknown>, location: string): string[] {
  if (declaration.kind === 'http') {
    const pathProblem = configPathProblem(declaration.url, `${location}.url`)
    return pathProblem ? [pathProblem] : []
  }
  if (declaration.kind !== 'stdio') return []
  const problems: string[] = []
  if (typeof declaration.command !== 'string' || !declaration.command.trim())
    problems.push(`${location}.command must be a non-empty string`)
  if (!Array.isArray(declaration.args) || declaration.args.some((arg) => typeof arg !== 'string'))
    problems.push(`${location}.args must be an array of strings`)
  problems.push(...environmentProblems(declaration.env, `${location}.env`))
  return problems
}

export function mcpServerDeclarationProblems(value: unknown): string[] {
  if (!Array.isArray(value)) return ['mcp.servers must be an array']
  const problems = value.flatMap(declarationProblems)
  const names = new Set<string>()
  for (const [index, declaration] of value.entries()) {
    const name = record(declaration)?.name
    if (typeof name !== 'string' || !SERVER_NAME.test(name)) continue
    if (names.has(name))
      problems.push(`mcp.servers.${index}.name duplicates server ${JSON.stringify(name)}`)
    names.add(name)
  }
  return problems
}

export function parseMcpServerDeclarations(value: unknown): McpServerDeclaration[] {
  const problems = mcpServerDeclarationProblems(value)
  if (problems.length) throw new Error(problems.join('; '))
  return value as McpServerDeclaration[]
}

export function missingMcpConfigMessage(path: string): string {
  return `config ${path} is missing; run ${PLATFORM_SLUG} config set ${path}`
}

function missingConfig(path: string): McpServerResolution {
  return {
    kind: 'refused',
    path,
    message: missingMcpConfigMessage(path),
  }
}

function resolvedHttpLaunch(
  declaration: McpHttpServerDeclaration,
  url: string,
  headers: Record<string, string>,
): Extract<McpServerResolution, { kind: 'resolved' }>['launch'] {
  const entry = Object.entries(declaration.headers).find(
    ([name, reference]) => name.toLowerCase() === 'authorization' && reference.scheme === 'Bearer',
  )
  const auth = entry ? { header: entry[0], path: entry[1].path } : undefined
  const secretPaths = Object.values(declaration.headers).map(({ path }) => path)
  return { kind: 'http', url, headers, secretPaths, ...(auth ? { auth } : {}) }
}

export function resolveMcpServer(
  declarations: readonly McpServerDeclaration[],
  serverName: string,
  reads: Readonly<Record<string, string | undefined>>,
): McpServerResolution {
  const declaration = declarations.find(({ name }) => name === serverName)
  if (!declaration)
    return { kind: 'refused', message: `unknown MCP server ${JSON.stringify(serverName)}` }
  if (declaration.kind === 'stdio') {
    const env: Record<string, string> = {}
    for (const [name, reference] of Object.entries(declaration.env ?? {})) {
      const value = reads[reference.path]
      if (!value) return missingConfig(reference.path)
      env[name] = value
    }
    return {
      kind: 'resolved',
      launch: { kind: 'stdio', command: declaration.command, args: declaration.args, env },
    }
  }
  const url = reads[declaration.url]
  if (!url) return missingConfig(declaration.url)
  const headers: Record<string, string> = {}
  for (const [name, reference] of Object.entries(declaration.headers)) {
    const value = reads[reference.path]
    if (!value) return missingConfig(reference.path)
    headers[name] = reference.scheme ? `${reference.scheme} ${value}` : value
  }
  return { kind: 'resolved', launch: resolvedHttpLaunch(declaration, url, headers) }
}

export async function resolveMcpServerWithConfigRead(
  declarations: readonly McpServerDeclaration[],
  serverName: string,
  read: McpConfigRead,
): Promise<McpServerResolution> {
  const declaration = declarations.find(({ name }) => name === serverName)
  if (!declaration) return resolveMcpServer(declarations, serverName, {})
  const paths =
    declaration.kind === 'http'
      ? [declaration.url, ...Object.values(declaration.headers).map(({ path }) => path)]
      : Object.values(declaration.env ?? {}).map(({ path }) => path)
  const values = await Promise.all(paths.map(async (path) => [path, await read(path)] as const))
  return resolveMcpServer(declarations, serverName, Object.fromEntries(values))
}
