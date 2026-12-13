// concern: settings-machine-declared-mcp-goose
/** Merges declared MCP proxies into Goose's global extension store. */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parse, stringify } from 'yaml'
import { PLATFORM_NAME, PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { McpServerDeclaration } from '../../../shared/mcp-server-resolver.ts'

type OwnedServer = { owner: string; server: McpServerDeclaration }
type JsonObject = Record<string, unknown>
type RenderResult = {
  target: string
  changed: boolean
  detail?: string
  refused?: boolean
}

function object(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : {}
}

function gooseDeclaredMcpEntry({ owner, server }: OwnedServer): JsonObject {
  return {
    type: 'stdio',
    name: server.name,
    cmd: PLATFORM_SLUG,
    args: ['mcp', 'connect', server.name, '--policy', 'reader', '--project', owner],
    enabled: true,
    timeout: 300,
    description: `Managed by ${PLATFORM_NAME}`,
  }
}

export function renderGooseDeclaredMcp(input: {
  environment: NodeJS.ProcessEnv
  declared: readonly OwnedServer[]
  managedNames: readonly string[]
  check: boolean
}): RenderResult {
  const home = input.environment.HOME
  if (!home) throw new Error('HOME is required to locate the Goose config')
  const path = join(home, '.config', 'goose', 'config.yaml')
  let root: JsonObject = {}
  try {
    if (existsSync(path)) root = object(parse(readFileSync(path, 'utf8')))
  } catch (error) {
    return {
      target: `MCP goose ${path}`,
      changed: false,
      refused: true,
      detail: `refusing to overwrite unparseable YAML ${path}: ${String((error as Error).message ?? error)}`,
    }
  }
  const currentExtensions = object(root.extensions)
  const desiredExtensions = Object.fromEntries(
    input.declared.map((owned) => [owned.server.name, gooseDeclaredMcpEntry(owned)]),
  )
  const managed = new Set([...input.managedNames, ...Object.keys(desiredExtensions)])
  const retained = Object.fromEntries(
    Object.entries(currentExtensions).filter(([name]) => !managed.has(name)),
  )
  root.extensions = {
    ...retained,
    ...desiredExtensions,
  }
  const rendered = stringify(root)
  const changed = [...managed].some(
    (name) => !isDeepStrictEqual(currentExtensions[name], desiredExtensions[name]),
  )
  if (changed && !input.check) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path, rendered, { mode: 0o600 })
  }
  return { target: `MCP goose ${path}`, changed }
}
