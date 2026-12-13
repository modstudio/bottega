// concern: settings-machine-declared-mcp-checkouts
/** Merges declared MCP proxies into per-checkout Grok and OpenCode stores. */

import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { parse as parseToml, stringify as stringifyToml } from '@decimalturn/toml-patch'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { addGitInfoExcludes, trackedCheckoutPath } from '../git/git-info-exclude.ts'
import type {
  DeclaredMcpPlacement,
  DeclaredMcpRenderResult,
  HarnessMcpStorePlan,
} from './settings-machine-declared-mcp.ts'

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
  path: string
  harness: 'grok' | 'opencode'
  names: readonly string[]
  managed: ReadonlySet<string>
  check: boolean
  tracked: (checkout: string, path: string) => boolean
  exclude: (checkout: string, paths: readonly string[]) => string
}

function symbolicLinkAt(path: string): boolean {
  return existsSync(path) && lstatSync(path).isSymbolicLink()
}

function renderCheckoutTarget(input: CheckoutRenderInput): DeclaredMcpRenderResult {
  const { harness, path } = input
  const target = `MCP ${harness} ${path}`
  const parent = dirname(path)
  if (symbolicLinkAt(path) || (harness === 'grok' && symbolicLinkAt(parent)))
    return {
      target,
      changed: false,
      refused: true,
      detail: `refusing to rewrite symbolic link ${symbolicLinkAt(path) ? path : parent}`,
    }
  if (input.tracked(input.checkout, input.relative))
    return {
      target,
      changed: false,
      refused: true,
      detail: `refusing to edit tracked checkout file ${path}`,
    }
  try {
    if (!input.check) input.exclude(input.checkout, [input.relative])
    const rendered =
      harness === 'grok'
        ? renderGrok(path, input.names, input.managed)
        : renderOpenCode(path, input.names, input.managed)
    const changed = write(path, rendered, input.check)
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
  placement: DeclaredMcpPlacement
  stores: HarnessMcpStorePlan['checkouts']
  harnesses: ReadonlySet<string>
  check: boolean
  tracked?: (checkout: string, path: string) => boolean
  exclude?: (checkout: string, paths: readonly string[]) => string
}): DeclaredMcpRenderResult[] {
  const managed = new Set(input.placement.managedNames)
  return input.placement.local.flatMap((local) => {
    const stores = input.stores.filter(
      (store) => store.checkout === local.path && input.harnesses.has(store.harness),
    )
    if (!stores.length) return []
    if (!existsSync(local.path))
      return [
        {
          target: `project ${local.path}`,
          changed: false,
          skipped: true,
          detail: 'checkout path does not exist',
        },
      ]
    return stores.map((store) =>
      renderCheckoutTarget({
        checkout: local.path,
        relative: store.relative,
        path: store.path,
        harness: store.harness,
        names: store.names,
        managed,
        check: input.check,
        tracked: input.tracked ?? trackedCheckoutPath,
        exclude: input.exclude ?? addGitInfoExcludes,
      }),
    )
  })
}
