#!/usr/bin/env bun
// concern: passable-refusal-site guard
/** Refuses passable override codes that no production pass site can reach. */

import { readFileSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Glob } from 'bun'
import { gitAt } from '../shared/git.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
const POLICY_FILE = 'orchestrator/src/refusal-override/refusal-override-policy.ts'
const BASELINE_FILE = 'scripts/quality/passable-refusal-sites.json'

export type PassableRefusalSource = { file: string; text: string }

function policyCodes(policy: string): string[] {
  const start = policy.indexOf('NON_HOOK_PASSABLE_CODES')
  const end = policy.indexOf(']', start)
  if (start < 0 || end < 0) throw new Error(`${POLICY_FILE} has no NON_HOOK_PASSABLE_CODES array`)
  return [...policy.slice(start, end).matchAll(/'([a-z-]+\.[a-z-]+)'/g)].map((match) => match[1]!)
}

function imports(file: string, source: string): string[] {
  return [...source.matchAll(/from\s+['"](\.[^'"]+)['"]/g)].flatMap((match) => {
    const dependency = normalize(join(dirname(file), match[1]!))
    return [dependency, `${dependency}.ts`, `${dependency}.tsx`, join(dependency, 'index.ts')]
  })
}

function containsCode(source: string, code: string): boolean {
  return [`'${code}'`, `"${code}"`, `\`${code}\``].some((literal) => source.includes(literal))
}

/** Every passable code whose missing or stale pass-site status breaks the shrink-only baseline. */
export function passableRefusalSiteFailures(
  policy: string,
  sources: readonly PassableRefusalSource[],
  baseline: readonly string[],
): string[] {
  const codes = policyCodes(policy)
  const files = new Map(sources.map(({ file, text }) => [normalize(file), text]))
  const reached = new Set(
    codes.filter((code) =>
      [...files].some(([file, source]) => {
        if (!/passRefusal\s*\(|\.pass\s*\(/.test(source)) return false
        if (containsCode(source, code)) return true
        return imports(file, source).some((dependency) => {
          const imported = files.get(dependency)
          return imported !== undefined && containsCode(imported, code)
        })
      }),
    ),
  )
  const known = new Set(codes)
  return [
    ...codes
      .filter((code) => !reached.has(code) && !baseline.includes(code))
      .map(
        (code) =>
          `${code}: passable refusal has no production pass site; call passRefusal with this code where the refusal is raised`,
      ),
    ...baseline
      .filter((code) => !known.has(code) || reached.has(code))
      .map(
        (code) =>
          `${code}: stale passable-refusal-site baseline entry; remove it from ${BASELINE_FILE}`,
      ),
  ]
}

/** Baseline entries newly added relative to the gate's base revision. */
export function passableRefusalBaselineGrowth(
  baseline: readonly string[],
  base: readonly string[],
): string[] {
  return baseline
    .filter((code) => !base.includes(code))
    .map(
      (code) =>
        `${code}: ${BASELINE_FILE} may only shrink; add a production pass site instead of baselining it`,
    )
}

function productionSources(): PassableRefusalSource[] {
  return [...new Glob('{orchestrator,hub,shared}/**/*.ts').scanSync(ROOT)]
    .filter(
      (file) =>
        !file.endsWith('.test.ts') &&
        !file.includes('/node_modules/') &&
        !file.includes('/refusal-override/'),
    )
    .map((file) => ({ file, text: readFileSync(join(ROOT, file), 'utf8') }))
}

function baseBaseline(argv: readonly string[]): string[] | null {
  const base = argv.find((argument) => argument.startsWith('--base='))?.slice(7)
  if (!base) return null
  const commit = gitAt(ROOT, ['rev-parse', '--verify', `${base}^{commit}`])
  if (commit.code !== 0) throw new Error(`cannot resolve base ${base}`)
  const revision = `${commit.stdout.trim()}:${BASELINE_FILE}`
  if (gitAt(ROOT, ['cat-file', '-e', revision]).code !== 0) return null
  const shown = gitAt(ROOT, ['show', revision])
  if (shown.code !== 0) throw new Error(`cannot read ${revision}`)
  return JSON.parse(shown.stdout) as string[]
}

function main(): boolean {
  const startedAt = performance.now()
  try {
    const baseline = JSON.parse(readFileSync(join(ROOT, BASELINE_FILE), 'utf8')) as string[]
    const base = baseBaseline(process.argv.slice(2))
    const failures = [
      ...passableRefusalSiteFailures(
        readFileSync(join(ROOT, POLICY_FILE), 'utf8'),
        productionSources(),
        baseline,
      ),
      ...(base ? passableRefusalBaselineGrowth(baseline, base) : []),
    ]
    for (const failure of failures) console.error(failure)
    if (failures.length > 0) return false
    console.log(`passable refusal site guard: ${(performance.now() - startedAt).toFixed(1)}ms`)
    return true
  } catch (error) {
    console.error(
      `passable refusal site guard could not read its sources: ${error instanceof Error ? error.message : String(error)}`,
    )
    return false
  }
}

if (import.meta.main && !main()) process.exit(1)
