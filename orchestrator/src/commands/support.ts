// concern: cli
/** Commander-only argv plumbing. Must not know any application concern. */

import { format } from 'node:util'
import type { Command, OptionValues } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { renderOverrideEntry } from '../../../shared/override-vocabulary.ts'
import { HEARTBEAT_REQUIRED_REFUSAL_CODE } from '../session/heartbeat-requirement-decision.ts'

export type CliFlags = {
  has(name: string): boolean
  flag(name: string): string | undefined
  values(name: string): string[]
}

let invocationArgv: string[] = []
export function setRawArgv(argv: string[]): void {
  invocationArgv = argv
}
export function rawArgv(_command: Command): string[] {
  return invocationArgv
}

export const describedCommand = (program: Command, name: string, description: string): Command =>
  program.command(name).description(description)

const optionKey = (name: string) =>
  name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())

/** Adapts Commander's already-parsed values to existing service flag ports. */
export function optionFlags(options: OptionValues): CliFlags {
  return {
    has: (name) =>
      name.startsWith('no-')
        ? options[optionKey(name.slice(3))] === false || Boolean(options[optionKey(name)])
        : Array.isArray(options[optionKey(name)])
          ? options[optionKey(name)].length > 0
          : Boolean(options[optionKey(name)]),
    flag: (name) => {
      const value = options[optionKey(name)]
      if (Array.isArray(value)) {
        if (value.length > 1) throw new Error(`--${name} may be supplied only once`)
        return value[0] === undefined ? undefined : String(value[0])
      }
      return value === undefined || typeof value === 'boolean' ? undefined : String(value)
    },
    values: (name) => {
      const value = options[optionKey(name)]
      if (Array.isArray(value)) return value.map(String)
      return value === undefined || typeof value === 'boolean' ? [] : [String(value)]
    },
  }
}

export const collect = (value: string, previous: string[]): string[] => [...previous, value]

/** Validates the changed-source cursor and its command-edge flag grammar. */
export function parseChangedAfter(input: {
  value: string | undefined
  since?: string
  hasRequestedRuns?: boolean
  json?: boolean
  jsonV1?: boolean
  limit?: string
  job?: string
  agent?: string
  live?: boolean
  unscored?: boolean
}): string | null {
  const { value } = input
  if (value === undefined) return null
  if (!value) throw new Error('--changed-after must be a non-empty cursor')
  if (input.since) throw new Error('--since and --changed-after cannot be combined')
  if (input.hasRequestedRuns)
    throw new Error(`${PLATFORM_SLUG} run list --id and --changed-after cannot be combined`)
  if (!input.json) throw new Error('--changed-after requires --json')
  if (input.jsonV1)
    throw new Error('--changed-after cannot be combined with --json v1; use --json (v2)')
  if (input.limit !== undefined) throw new Error('--limit and --changed-after cannot be combined')
  if (input.job !== undefined) throw new Error('--job and --changed-after cannot be combined')
  if (input.agent !== undefined) throw new Error('--agent and --changed-after cannot be combined')
  if (input.live) throw new Error('--live and --changed-after cannot be combined')
  if (input.unscored) throw new Error('--unscored and --changed-after cannot be combined')
  return value
}

/** Extracts positional values from Commander's variadic action callback. */
export const values = (input: unknown[]): string[] =>
  input
    .flatMap((value) => (Array.isArray(value) ? value : [value]))
    .filter((value): value is string => typeof value === 'string')

/** Extracts the command from Commander's action callback arguments. */
export const actionCommand = (input: unknown[]): Command => input.at(-1) as Command

/** Carries parsed Commander values to product grammars retained for a later slice. */
export function productArgv(command: string, args: string[], options: OptionValues): string[] {
  const flags = Object.entries(options).flatMap(([name, value]) => {
    const flag = `--${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`
    if (value === false || value === undefined) return []
    if (value === true) return [flag]
    if (Array.isArray(value)) return value.flatMap((item) => [flag, String(item)])
    return [flag, String(value)]
  })
  return [command, ...args, ...flags]
}

export function duration(ms: number | null | undefined): string {
  if (ms == null) return '—'
  const seconds = ms / 1000
  if (seconds < 60) return `${seconds.toFixed(1)}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${String(Math.round(seconds % 60)).padStart(2, '0')}s`
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`
}

export function writeStdout(value: string): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(value, (error) => (error ? reject(error) : resolve()))
  })
}

/**
 * Every adapter writes stdout through here and the program awaits the queue
 * before it returns. Under Bun a bare console.log to a slow pipe is cut at the
 * pipe buffer once node:process is loaded (Commander loads it), so a large JSON
 * document reached a shell capture as a 65,536-byte fragment; a write with a
 * completion callback is delivered whole. A closed reader is not an error here.
 */
const pending: Promise<void>[] = []
export function log(...values: unknown[]): void {
  pending.push(writeStdout(`${format(...values)}\n`).catch(() => undefined))
}
export function write(value: string): void {
  pending.push(writeStdout(value).catch(() => undefined))
}
export async function drainStdout(): Promise<void> {
  while (pending.length) await Promise.all(pending.splice(0))
}

/** The entry form that passes a refusal for a session with no armed heartbeat, for a verb's help. */
export const HEARTBEAT_UNARMED_ENTRY = renderOverrideEntry({
  bin: PLATFORM_SLUG,
  code: HEARTBEAT_REQUIRED_REFUSAL_CODE,
  ruling: 'optional',
  followedBy: 'before the command',
})

/** The help sentence that names the user's override entry for a turn refused for lack of an open workflow cursor. */
export const unboundEntryHelp = (verb: string): string =>
  `; a turn without its open workflow cursor is refused, and the user passes it with ${renderOverrideEntry({ bin: PLATFORM_SLUG, code: 'dispatch.unbound-run', ruling: 'optional', followedBy: `run ${verb} ...` })}`
