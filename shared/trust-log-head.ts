import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type ConfigEnvironment, resolveConfigRoot } from './config-directory.ts'
import { machineAnchorCommand } from './credential-machine-trust.ts'
import { readOwnerOnlySecretFile } from './file-backed-secret-paths.ts'
import { refusal, renderRefusal } from './refusal.ts'

function pathFor(spaceId: string, env: ConfigEnvironment): string {
  if (!/^[A-Za-z0-9_-]+$/.test(spaceId))
    throw new Error(
      renderRefusal(
        refusal(
          'trust-log-head.space-id-unsafe',
          'refusing trust log head: space id is not safe as a file name',
          {
            kind: 'edit',
            text: 'use a space id made only of letters, digits, underscores and hyphens',
          },
        ),
      ),
    )
  return join(resolveConfigRoot(env), 'trust-log-heads', spaceId)
}

export function readRememberedTrustLogHead(
  spaceId: string,
  env: ConfigEnvironment = process.env,
): Uint8Array | null {
  const path = pathFor(spaceId, env)
  const value = readOwnerOnlySecretFile(path, 'remembered trust log head')
  if (value === null) return null
  const normalized = value.trim()
  if (!/^[0-9a-f]{64}$/.test(normalized))
    throw new Error(
      renderRefusal(
        refusal(
          'trust-log-head.not-hex',
          `refusing remembered trust log head ${path}: contents must be lowercase hex`,
          {
            kind: 'edit',
            text: `restore the file from a backup so it holds 64 lowercase hex characters; removing it weakens the pin, so the user decides whether to remove it and anchors again with \`${machineAnchorCommand('<slug>')}\``,
          },
        ),
      ),
    )
  return new Uint8Array(Buffer.from(normalized, 'hex'))
}

export function writeRememberedTrustLogHead(
  spaceId: string,
  head: Uint8Array,
  env: ConfigEnvironment = process.env,
): void {
  if (head.byteLength !== 32)
    throw new Error(
      renderRefusal(
        refusal(
          'trust-log-head.wrong-length',
          'refusing remembered trust log head: head must be 32 bytes',
          { kind: 'edit', text: 'remember a head of exactly 32 bytes' },
        ),
      ),
    )
  const directory = join(resolveConfigRoot(env), 'trust-log-heads')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  chmodSync(directory, 0o700)
  const path = pathFor(spaceId, env)
  const temporary = `${path}.tmp-${process.pid}`
  writeFileSync(temporary, `${Buffer.from(head).toString('hex')}\n`, { mode: 0o600, flag: 'wx' })
  chmodSync(temporary, 0o600)
  renameSync(temporary, path)
  chmodSync(path, 0o600)
}
