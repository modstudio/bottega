// concern: database template decisions
/** Pure hashing, paths, retention, and command plans for per-schema database templates. */

import { createHash } from 'node:crypto'
import { join } from 'node:path'
import {
  DATABASE_TEMPLATE_HASH_STEM_LENGTH,
  databaseTemplateName,
} from '../lifecycle/change-tree-child-name.ts'
import { type DatabaseEngine, quotedDatabaseName } from './database-identity.ts'
import type { DatabaseCommand } from './database-provision-plan.ts'

export type SchemaFile = { path: string; contents: string | Uint8Array }
export type TemplateManifest = {
  hash: string
  project: string
  engine: 'postgres' | 'mariadb'
  builtAt: string
  databaseKey: string
}

export function schemaHash(files: readonly SchemaFile[]): string {
  const hash = createHash('sha256')
  for (const file of [...files].sort((left, right) => left.path.localeCompare(right.path))) {
    hash.update(file.path)
    hash.update('\0')
    hash.update(file.contents)
    hash.update('\0')
  }
  return hash.digest('hex')
}

export function templateStatePaths(
  stateRoot: string,
  project: string,
  databaseKey: string,
  hash: string,
) {
  const directory = join(stateRoot, 'templates', project, databaseKey)
  const stem = join(directory, hash.slice(0, DATABASE_TEMPLATE_HASH_STEM_LENGTH))
  return { directory, manifest: `${stem}.json`, dump: `${stem}.sql` }
}

const postgres = (statements: string | readonly string[], output?: 'names'): DatabaseCommand => ({
  argv: [
    'psql',
    '--no-psqlrc',
    '--set=ON_ERROR_STOP=1',
    '--dbname=postgres',
    '--tuples-only',
    '--no-align',
    ...(typeof statements === 'string' ? [statements] : statements).flatMap((statement) => [
      '--command',
      statement,
    ]),
  ],
  output,
})

export function databaseTemplatePlan(input: {
  engine: Extract<DatabaseEngine, 'postgres' | 'mariadb'>
  project: string
  databaseKey: string
  hash: string
  dumpPath: string
}) {
  const name = databaseTemplateName(input.project, input.databaseKey, input.hash)
  const quoted = quotedDatabaseName(input.engine, name)
  if (input.engine === 'postgres')
    return {
      name,
      inspect: postgres(
        `SELECT datname FROM pg_database WHERE datname = '${name.replaceAll("'", "''")}' AND datistemplate AND NOT datallowconn`,
        'names',
      ),
      create: postgres(`CREATE DATABASE ${quoted}`),
      seal: postgres(`ALTER DATABASE ${quoted} WITH IS_TEMPLATE true ALLOW_CONNECTIONS false`),
      dump: null,
      drop: databaseTemplateDropCommand(input.engine, name),
    }
  return {
    name,
    inspect: {
      argv: [
        'mariadb',
        '--batch',
        '--skip-column-names',
        `--execute=SELECT SCHEMA_NAME FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME = '${name.replaceAll("'", "''")}'`,
      ],
      output: 'names' as const,
    },
    create: { argv: ['mariadb', `--execute=CREATE DATABASE ${quoted}`] },
    seal: null,
    dump: {
      argv: ['mariadb-dump', '--single-transaction', '--skip-lock-tables', name],
      output: 'dump' as const,
      path: input.dumpPath,
    },
    drop: databaseTemplateDropCommand(input.engine, name),
  }
}

export function databaseTemplateInventoryCommand(input: {
  engine: 'postgres' | 'mariadb'
  project: string
  databaseKey: string
}): DatabaseCommand {
  const prefix = databaseTemplateName(input.project, input.databaseKey, '0'.repeat(64)).slice(
    0,
    -DATABASE_TEMPLATE_HASH_STEM_LENGTH,
  )
  const pattern = `${prefix.replaceAll('!', '!!').replaceAll('_', '!_').replaceAll('%', '!%').replaceAll("'", "''")}____________`
  return input.engine === 'postgres'
    ? postgres(
        `SELECT datname FROM pg_database WHERE datname LIKE '${pattern}' ESCAPE '!' ORDER BY datname LIMIT 1000`,
        'names',
      )
    : {
        argv: [
          'mariadb',
          '--batch',
          '--skip-column-names',
          `--execute=SELECT SCHEMA_NAME FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME LIKE '${pattern}' ESCAPE '!' ORDER BY SCHEMA_NAME LIMIT 1000`,
        ],
        output: 'names',
      }
}

export function databaseTemplateDropCommand(
  engine: 'postgres' | 'mariadb',
  name: string,
): DatabaseCommand {
  const quoted = quotedDatabaseName(engine, name)
  return engine === 'postgres'
    ? postgres([
        `DO $unseal$ BEGIN IF EXISTS (SELECT FROM pg_database WHERE datname = '${name.replaceAll("'", "''")}' AND datistemplate) THEN ALTER DATABASE ${quoted} WITH IS_TEMPLATE false; END IF; END $unseal$`,
        `DROP DATABASE IF EXISTS ${quoted} WITH (FORCE)`,
      ])
    : { argv: ['mariadb', `--execute=DROP DATABASE IF EXISTS ${quoted}`] }
}

export function retainedTemplateHashes(input: {
  current: string
  manifests: readonly TemplateManifest[]
  live: ReadonlySet<string>
}): Set<string> {
  const previous = input.manifests
    .filter((manifest) => manifest.hash !== input.current)
    .sort((left, right) => right.builtAt.localeCompare(left.builtAt))[0]?.hash
  return new Set([input.current, ...(previous ? [previous] : []), ...input.live])
}
