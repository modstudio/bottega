#!/usr/bin/env bun
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Glob } from 'bun'
import type { ICruiseResult } from 'dependency-cruiser'
import { CONCERNS } from '../shared/brand.ts'
import { gitAt } from '../shared/git'
import {
  dependencyCruiserConfig,
  lineageCoverageArchitectureRule,
  modules,
} from './architecture.ts'
import {
  hubBrowserNoNodeBuiltinConfig,
  hubBrowserRoots,
  importBoundaries,
} from './architecture-boundaries.ts'
import {
  ARCHITECTURE_CRUISE_ENTRIES,
  ARCHITECTURE_CRUISE_ROOTS,
  architectureCruiseCoverageViolations,
  runArchitectureCruise,
} from './architecture-cruise.ts'
import { privateDocImports } from './architecture-doc-modules.ts'
import {
  hubViewsDocsModeLiteralLines,
  hubViewsDocsModeLiteralRuleName,
} from './architecture-hub-data.ts'
import {
  identityReferenceGuardViolations,
  identityReferenceViolationCount,
} from './architecture-identity-reference.ts'
import {
  lineageCoverageSourceRoots,
  lineageCoverageViolations,
} from './architecture-lineage.ts'
import { architectureRatchetFailureLines } from './architecture-ratchet-output.ts'
import { reviewFunnelPrivateDecisionImports } from './architecture-review-boundaries.ts'
import {
  duplicateImportBoundaryNameViolations,
  missingTypeOnlyImportBoundaryViolations,
} from './architecture-type-only-boundaries.ts'
import {
  architectureUndeclaredModules,
  countUndeclaredModules,
  DECLARED_SOURCE_ROOTS,
  isProductionSourceFile,
  parseUndeclaredModulesBaseline,
} from './architecture-undeclared-modules.ts'
import { architectureViolationRatchet } from './architecture-violation-baseline.ts'
import { importSpecifiers } from './import-scanner.ts'
import { identityReferenceBaseline } from './quality/identity-reference-baseline.ts'
import { undeclaredModulesBaseline } from './quality/undeclared-modules-baseline.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
const BASELINE_FILE = 'scripts/quality/undeclared-modules-baseline.ts'
const manifestFiles: string[] = modules.map(({ file }) => file)
const violations: string[] = []
const manifestFileCounts = new Map<string, number>()
const identityReferenceCounts: Record<string, number> = {}

violations.push(...(await missingTypeOnlyImportBoundaryViolations(importBoundaries)))
violations.push(...duplicateImportBoundaryNameViolations(importBoundaries))

for (const file of manifestFiles) {
  manifestFileCounts.set(file, (manifestFileCounts.get(file) ?? 0) + 1)
}
for (const [file, count] of manifestFileCounts) {
  if (count > 1) {
    violations.push(`manifest module declares ${file} more than once; keep one declaration`)
  }
}

/** The `--base=<commit>` the gate passes; the frozen baseline is compared against it. */
function argumentsOrExit(argv: readonly string[]): { base: string | null; full: boolean } {
  let base: string | null = null
  let full = false
  for (const argument of argv) {
    if (argument === '--full' && !full) {
      full = true
      continue
    }
    if (!argument.startsWith('--base=') || argument.length === '--base='.length || base !== null) {
      console.error('usage: bun scripts/check-architecture.ts [--base=<commit>] [--full]')
      process.exit(1)
    }
    base = argument.slice('--base='.length)
  }
  return { base, full }
}

/**
 * The baseline as the base revision froze it. A revision that has no baseline module yet, or
 * no base argument at all, leaves nothing to shrink from.
 */
function baseBaselineOrExit(commit: string | null): string[] | null {
  if (!commit) return null
  const result = gitAt(ROOT, ['show', `${commit}:${BASELINE_FILE}`])
  if (result.code === 0) return parseUndeclaredModulesBaseline(result.stdout)
  const error = result.stderr
  if (error.includes('does not exist in') || error.includes('exists on disk, but not in'))
    return null
  const detail = result.timedOut
    ? `git show ${commit}:${BASELINE_FILE} exceeded its bounded-call deadline`
    : error.trim() || `git show exited ${result.code}`
  console.error(`could not read the base undeclared-modules baseline at ${commit}: ${detail}`)
  process.exit(1)
}

/** Every source file a manifest module must account for, read from the checkout. */
function declaredSourceFiles() {
  const files: string[] = []
  for (const root of DECLARED_SOURCE_ROOTS) {
    for (const relative of new Glob('**/*.{ts,tsx}').scanSync({ cwd: join(ROOT, root) })) {
      files.push(`${root}/${relative}`)
    }
  }
  return files
}

// The baseline is judged as the base revision froze it, so a baseline line cannot be added
// alongside the undeclared file it hides.
const { base, full } = argumentsOrExit(Bun.argv.slice(2))
const baseUndeclaredBaseline = baseBaselineOrExit(base)

for (const relative of new Glob('**/*.{ts,tsx}').scanSync({
  cwd: join(ROOT, 'hub/views/src/docs'),
})) {
  const file = `hub/views/src/docs/${relative}`
  if (!isProductionSourceFile(file)) continue
  for (const line of hubViewsDocsModeLiteralLines(readFileSync(join(ROOT, file), 'utf8'))) {
    violations.push(
      `${file}:${line} (${hubViewsDocsModeLiteralRuleName}): docs components receive mode-neutral props`,
    )
  }
}

for (const root of [...CONCERNS, 'shared']) {
  const directory = join(ROOT, root)
  if (!existsSync(directory)) continue
  for (const relative of new Glob('**/*.{ts,tsx}').scanSync({ cwd: directory })) {
    const file = `${root}/${relative}`
    if (!isProductionSourceFile(file)) continue
    const sourceText = readFileSync(join(ROOT, file), 'utf8')
    const imports = importSpecifiers(sourceText)
    const bypasses = identityReferenceViolationCount(sourceText, file)
    if (bypasses > 0) identityReferenceCounts[file] = bypasses
    for (const expression of imports.unresolvedRelative) {
      violations.push(`${file}: unresolved relative import at ${expression}`)
    }
    for (const imported of imports.namedImports) {
      const source = imported.specifier.startsWith('.')
        ? normalize(join(dirname(file), imported.specifier))
        : imported.specifier
      const declaration = privateDocImports.find(
        (entry) =>
          (entry.source === source || entry.source === `${source}.ts`) &&
          entry.name === imported.name,
      )
      if (declaration && declaration.importer !== file) {
        violations.push(
          `${file}: ${imported.name} from ${source} is private to ${declaration.importer}`,
        )
      }
      const funnelDecision = reviewFunnelPrivateDecisionImports.find(
        (entry) =>
          (entry.source === source || entry.source === `${source}.ts`) &&
          entry.name === imported.name,
      )
      if (funnelDecision && !file.startsWith('orchestrator/src/review-funnel/')) {
        violations.push(
          `${file}: ${imported.name} from ${source} is private to orchestrator/src/review-funnel/`,
        )
      }
    }
    for (const specifier of imports.moduleImports) {
      const source = specifier.startsWith('.')
        ? normalize(join(dirname(file), specifier))
        : specifier
      const declarations = privateDocImports.filter(
        (entry) => entry.source === source || entry.source === `${source}.ts`,
      )
      for (const declaration of declarations) {
        if (declaration.importer === file) continue
        violations.push(
          `${file}: whole-module import or re-export of ${source} exposes private ${declaration.name} to ${declaration.importer}`,
        )
      }
      if (
        !file.startsWith('orchestrator/src/review-funnel/') &&
        reviewFunnelPrivateDecisionImports.some(
          (entry) => entry.source === source || entry.source === `${source}.ts`,
        )
      ) {
        violations.push(
          `${file}: whole-module import or re-export of ${source} exposes review-funnel-private decisions`,
        )
      }
    }
  }
}

violations.push(
  ...identityReferenceGuardViolations(identityReferenceCounts, identityReferenceBaseline),
)

for (const { file } of modules) {
  if (!existsSync(join(ROOT, file))) violations.push(`manifest module names missing file ${file}`)
}

// Every non-test source file under the declared roots must belong to a manifest module; the
// frozen baseline holds the files that do not yet, and only shrinks.
const sourceFiles = declaredSourceFiles()
const lineageSources = new Map<string, string>()
for (const root of lineageCoverageSourceRoots) {
  for (const relative of new Glob('**/*.{ts,tsx}').scanSync({ cwd: join(ROOT, root) })) {
    if (
      relative.endsWith('.test.ts') ||
      relative.endsWith('.test.tsx') ||
      relative.endsWith('.fixture.ts') ||
      relative.endsWith('.fixture.tsx')
    )
      continue
    const file = `${root}/${relative}`
    lineageSources.set(file, readFileSync(join(ROOT, file), 'utf8'))
  }
}
const lineage = lineageCoverageViolations(lineageSources, lineageCoverageArchitectureRule)
violations.push(...lineage.violations)
console.log(
  `lineage coverage ancestry baseline: ${lineageCoverageArchitectureRule.baselineSites} sites; current ${lineage.sites} sites in ${lineage.files} files`,
)
for (const violation of architectureUndeclaredModules(
  sourceFiles,
  manifestFiles,
  undeclaredModulesBaseline,
  baseUndeclaredBaseline,
)) {
  violations.push(violation)
}
const undeclaredCount = countUndeclaredModules(sourceFiles, manifestFiles)

if (violations.length) {
  for (const violation of violations) console.error(violation)
  process.exit(1)
}

function architectureResult(stdout: string): ICruiseResult {
  const result: unknown = JSON.parse(stdout)
  if (
    typeof result !== 'object' ||
    result === null ||
    !('summary' in result) ||
    typeof result.summary !== 'object' ||
    result.summary === null ||
    !('violations' in result.summary) ||
    !Array.isArray(result.summary.violations) ||
    !('modules' in result) ||
    !Array.isArray(result.modules)
  ) {
    throw new Error('dependency-cruiser JSON has no modules or summary.violations array')
  }
  return result as ICruiseResult
}

const startedAt = performance.now()
const cruise = await runArchitectureCruise({
  entries: ARCHITECTURE_CRUISE_ENTRIES,
  extraArgs: ['--output-type', 'json'],
  stdout: 'pipe',
})

const result = architectureResult(cruise.stdout)
const coverageViolations = architectureCruiseCoverageViolations({
  moduleSources: result.modules.map(({ source }) => source),
  manifestSources: modules.map(({ file }) => file),
  roots: ARCHITECTURE_CRUISE_ROOTS,
})
if (coverageViolations.length) {
  for (const violation of coverageViolations) console.error(`check-architecture: ${violation}`)
  process.exit(1)
}
const current = result.summary.violations
const errorViolations = current.filter(({ rule }) => rule.severity === 'error')
const ratchet = architectureViolationRatchet(
  errorViolations.map(({ rule, from, to }) => ({ rule: rule.name, from, to })),
)

if (ratchet.newViolations.length || ratchet.fixedBaseline.length) {
  const ruleComments = new Map(
    dependencyCruiserConfig()
      .forbidden.filter((rule) => rule.comment)
      .map((rule) => [rule.name, rule.comment!]),
  )
  for (const line of architectureRatchetFailureLines({
    ratchet,
    ruleComments,
    full,
  }))
    console.error(line)
  process.exit(1)
}

const hubBrowserCruise = await runArchitectureCruise({
  config: hubBrowserNoNodeBuiltinConfig(dependencyCruiserConfig().options),
  entries: hubBrowserRoots,
  extraArgs: ['--output-type', 'json'],
  stdout: 'pipe',
})
if (hubBrowserCruise.exitCode !== 0) {
  console.error(
    `check-architecture: hub browser dependency cruise exited ${hubBrowserCruise.exitCode}`,
  )
  process.exit(1)
}
const hubBrowserResult = architectureResult(hubBrowserCruise.stdout)
const hubBrowserViolations = hubBrowserResult.summary.violations.filter(
  ({ rule }) => rule.severity === 'error',
)
const hubBrowserCoverageViolations = architectureCruiseCoverageViolations({
  moduleSources: hubBrowserResult.modules.map(({ source }) => source),
  manifestSources: [],
  roots: hubBrowserRoots,
})
if (hubBrowserViolations.length) {
  for (const { from, to, via } of hubBrowserViolations) {
    const chain = via?.map(({ name }) => name).join(' -> ') ?? `${from} -> ${to}`
    console.error(`${from} reaches ${to} via ${chain}`)
  }
  console.error(
    'Browser hub packages must import a browser-safe shared/ module, or use import type.',
  )
}
for (const violation of hubBrowserCoverageViolations)
  console.error(`check-architecture: hub browser ${violation}`)
if (hubBrowserViolations.length || hubBrowserCoverageViolations.length) process.exit(1)

console.log(
  `check-architecture: ok (${modules.length} manifest modules, ${result.modules.length} cruised modules, ${undeclaredCount} undeclared, depcruise ${((performance.now() - startedAt) / 1000).toFixed(2)}s)`,
)
