#!/usr/bin/env bun
/** Refuses hand-written choices of a run tree outside the owning run-tree module. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Glob } from 'bun'

const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
const PRODUCTION_ROOT = 'orchestrator/src'
const RUN_TREE_MODULE = 'orchestrator/src/run/run-tree.ts'
const SQL_RUN_TREE_CHOICE =
  /\b(?:COALESCE|IFNULL)\s*\(\s*(?:[A-Za-z_$][\w$]*\s*\.\s*)?(worktree|cwd)\s*,\s*(?:[A-Za-z_$][\w$]*\s*\.\s*)?(worktree|cwd)\s*\)/gi
const ROW_RUN_TREE_CHOICE =
  /\b[A-Za-z_$][\w$]*\s*\.\s*(worktree|cwd)\s*\?\?\s*[A-Za-z_$][\w$]*\s*\.\s*(worktree|cwd)\b/gi

// CASE and ternary spellings are intentionally outside this check's measured class.
function choiceLines(
  source: string,
  pattern: RegExp,
  file: string,
  remedy: 'runTreeSql' | 'runTree',
): string[] {
  return [...source.matchAll(pattern)]
    .filter((match) => match[1]?.toLowerCase() !== match[2]?.toLowerCase())
    .map((match) => {
      const line = source.slice(0, match.index).split('\n').length
      return `${file}:${line}: use ${remedy} from orchestrator/src/run/run-tree.ts`
    })
}

export function runTreeChoiceViolations(source: string, file: string): string[] {
  if (file === RUN_TREE_MODULE) return []
  return [
    ...choiceLines(source, SQL_RUN_TREE_CHOICE, file, 'runTreeSql'),
    ...choiceLines(source, ROW_RUN_TREE_CHOICE, file, 'runTree'),
  ]
}

if (import.meta.main) {
  const violations: string[] = []
  for (const relative of new Glob('**/*.ts').scanSync({ cwd: join(ROOT, PRODUCTION_ROOT) })) {
    if (relative.endsWith('.test.ts')) continue
    const file = join(PRODUCTION_ROOT, relative)
    violations.push(...runTreeChoiceViolations(readFileSync(join(ROOT, file), 'utf8'), file))
  }
  for (const violation of violations) console.error(violation)
  if (violations.length) process.exit(1)
  console.log('check-run-tree-choice: ok')
}
