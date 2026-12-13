// concern: settings-machine-declared-mcp-checkouts
/** Merges declared MCP proxies into per-checkout Grok and OpenCode stores. */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parse as parseToml, stringify as stringifyToml } from '@decimalturn/toml-patch'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { McpServerDeclaration } from '../../../shared/mcp-server-resolver.ts'
import { addGitInfoExcludes, trackedCheckoutPath } from '../git/git-info-exclude.ts'

type Placement = {
  managedNames: string[]
  user: McpServerDeclaration[]
  local: Array<{ path: string; servers: McpServerDeclaration[] }>
}
type RenderResult = { target: string; changed: boolean; detail?: string; refused?: boolean }

type JsonObject = Record<string, unknown>
function object(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : {}
}

function write(path: string, rendered: string, check: boolean): boolean {
  const changed = (existsSync(path) ? readFileSync(path, 'utf8') : '') !== rendered
  if (changed && !check) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path, rendered, { mode: 0o600 })
  }
  return changed
}

function desired(names: readonly string[]): JsonObject {
  return Object.fromEntries(
    names.map((name) => [name, { command: PLATFORM_SLUG, args: ['mcp', 'connect', name] }]),
  )
}

function merge(current: unknown, managed: ReadonlySet<string>, next: JsonObject): JsonObject {
  return {
    ...Object.fromEntries(Object.entries(object(current)).filter(([name]) => !managed.has(name))),
    ...next,
  }
}

function renderGrok(path: string, names: readonly string[], managed: ReadonlySet<string>): string {
  const root = existsSync(path) ? (parseToml(readFileSync(path, 'utf8')) as JsonObject) : {}
  root.mcp_servers = merge(root.mcp_servers, managed, desired(names))
  return stringifyToml(root)
}

function renderOpenCode(
  path: string,
  names: readonly string[],
  managed: ReadonlySet<string>,
): string {
  const root = existsSync(path) ? object(JSON.parse(readFileSync(path, 'utf8'))) : {}
  const mcp = object(root.mcp)
  const entries = Object.fromEntries(
    names.map((name) => [
      name,
      { type: 'local', command: [PLATFORM_SLUG, 'mcp', 'connect', name] },
    ]),
  )
  mcp.servers = merge(mcp.servers, managed, entries)
  root.mcp = mcp
  return `${JSON.stringify(root, null, 2)}\n`
}

type CheckoutRenderInput = {
  checkout: string
  relative: string
  names: readonly string[]
  managed: ReadonlySet<string>
  check: boolean
  tracked: (checkout: string, path: string) => boolean
  exclude: (checkout: string, paths: readonly string[]) => string
}

function renderCheckoutTarget(input: CheckoutRenderInput): RenderResult {
  const harness = input.relative.startsWith('.grok') ? 'grok' : 'opencode'
  const path = join(input.checkout, input.relative)
  const target = `MCP ${harness} ${path}`
  if (input.tracked(input.checkout, input.relative))
    return {
      target,
      changed: false,
      refused: true,
      detail: `refusing to edit tracked checkout file ${path}`,
    }
  try {
    const rendered =
      harness === 'grok'
        ? renderGrok(path, input.names, input.managed)
        : renderOpenCode(path, input.names, input.managed)
    const changed = write(path, rendered, input.check)
    if (!input.check) input.exclude(input.checkout, [input.relative])
    return { target, changed }
  } catch (error) {
    return {
      target,
      changed: false,
      refused: true,
      detail: String((error as Error).message ?? error),
    }
  }
}

export function renderCheckoutDeclaredMcp(input: {
  placement: Placement
  harnesses: ReadonlySet<string>
  check: boolean
  tracked?: (checkout: string, path: string) => boolean
  exclude?: (checkout: string, paths: readonly string[]) => string
}): RenderResult[] {
  const managed = new Set(input.placement.managedNames)
  const targets = [
    input.harnesses.has('grok') ? '.grok/config.toml' : null,
    input.harnesses.has('opencode') ? 'opencode.json' : null,
  ].filter((path): path is string => Boolean(path))
  return input.placement.local.flatMap((local) => {
    const names = [
      ...input.placement.user.map(({ name }) => name),
      ...local.servers.map(({ name }) => name),
    ]
    return targets.map((relative) =>
      renderCheckoutTarget({
        checkout: local.path,
        relative,
        names,
        managed,
        check: input.check,
        tracked: input.tracked ?? trackedCheckoutPath,
        exclude: input.exclude ?? addGitInfoExcludes,
      }),
    )
  })
}
