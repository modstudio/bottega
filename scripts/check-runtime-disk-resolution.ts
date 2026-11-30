#!/usr/bin/env bun
/** Refuse module resolution that looks on disk even though release binaries carry their graph. */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isProductionSourceFile } from './architecture-undeclared-modules.ts'

const SOURCE_ROOTS = ['hub/src', 'orchestrator/src', 'shared']
const TYPESCRIPT_FILE = /\.[cm]?tsx?$/
const DISK_RESOLUTION =
  /\b(?:Bun\s*\.\s*resolveSync|require\s*\.\s*resolve|import\s*\.\s*meta\s*\.\s*resolve)\s*\(/

/** Return one-based lines containing runtime module resolution in production TypeScript. */
export function runtimeDiskResolutionViolationLines(sourceText: string, path: string): number[] {
  const normalized = path.replaceAll('\\', '/')
  if (normalized.startsWith('scripts/') || !isProductionSourceFile(normalized)) return []
  return sourceText
    .split('\n')
    .flatMap((line, index) => (DISK_RESOLUTION.test(line) ? [index + 1] : []))
}

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return entry.isFile() && TYPESCRIPT_FILE.test(entry.name) ? [path] : []
  })
}

if (import.meta.main) {
  const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
  const violations = SOURCE_ROOTS.flatMap((directory) =>
    sourceFiles(join(root, directory)).flatMap((absolute) => {
      const path = relative(root, absolute)
      return runtimeDiskResolutionViolationLines(readFileSync(absolute, 'utf8'), path).map(
        (line) =>
          `${path}:${line}: import the module instead of resolving it on disk, because the compiled binary carries its module graph`,
      )
    }),
  )
  if (violations.length) {
    console.error(`runtime disk resolution check failed\n${violations.join('\n')}`)
    process.exit(1)
  }
  console.log('runtime disk resolution check passed')
}
