// concern: persisted reconciliation state for external SSH key blocks
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'

const stateSchema = z.strictObject({
  applied: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  retryAt: z.number().int().nonnegative().optional(),
})
type State = z.infer<typeof stateSchema>

export function externalBlockStatePath(root: string, id: string, user: string): string {
  return join(root, 'ssh-external', `${id}-${user}.json`)
}

export function readExternalBlockState(path: string): State {
  try {
    return stateSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
  } catch {
    return {}
  }
}

export function writeExternalBlockState(path: string, state: State): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const next = `${path}.${Bun.randomUUIDv7()}`
  try {
    writeFileSync(next, JSON.stringify(state), { flag: 'wx', mode: 0o600 })
    renameSync(next, path)
  } finally {
    rmSync(next, { force: true })
  }
}

/**
 * What this machine last wrote and the trust log it wrote it under. Another machine may have changed the
 * block since, so any join or revocation makes every machine check the server again.
 */
export function blockHash(body: string, trustHead: Uint8Array | null): string {
  return createHash('sha256')
    .update(trustHead ?? '')
    .update('\0')
    .update(body)
    .digest('hex')
}

export function noteExternalKeyBlock(
  root: string,
  id: string,
  user: string,
  body: string | null,
  trustHead: Uint8Array | null,
): void {
  const path = externalBlockStatePath(root, id, user)
  if (body === null) rmSync(path, { force: true })
  else writeExternalBlockState(path, { applied: blockHash(body, trustHead) })
}
