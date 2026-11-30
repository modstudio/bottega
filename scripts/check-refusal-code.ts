#!/usr/bin/env bun
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as ts from 'typescript'
import { ratchetDecision } from '../shared/ratchet.ts'
import {
  isRefusalCall,
  productionPath,
  refusalBindings,
  refusalSourceFiles,
} from './check-refusal-remedy.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
const BASELINE_PATH = resolve(ROOT, 'scripts/quality/refusal-code.json')
export const REFUSAL_CODE_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*(\.[a-z0-9]+(-[a-z0-9]+)*)+$/

type RefusalCodeFinding = { file: string; line: number; message: string }
export type RefusalCodeFindings = { codes: RefusalCodeFinding[]; uncodedCount: number }

const lineOf = (source: ts.SourceFile, node: ts.Node) =>
  source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1

export function refusalCodeFindings(files: Readonly<Record<string, string>>): RefusalCodeFindings {
  const codes: RefusalCodeFinding[] = []
  const sites = new Map<string, { file: string; line: number }>()
  let uncodedCount = 0
  for (const [file, text] of Object.entries(files)) {
    if (!productionPath(file)) continue
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
    const coded = refusalBindings(file, source, new Set(['refusal']))
    const uncoded = refusalBindings(file, source, new Set(['uncodedRefusal']))
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        isRefusalCall(node.expression, uncoded, new Set(['uncodedRefusal']))
      ) {
        uncodedCount += 1
      }
      if (ts.isCallExpression(node) && isRefusalCall(node.expression, coded)) {
        const line = lineOf(source, node)
        const argument = node.arguments[0]
        if (!argument || !ts.isStringLiteral(argument)) {
          codes.push({ file, line, message: 'refusal code must be a string literal' })
        } else if (!REFUSAL_CODE_PATTERN.test(argument.text)) {
          codes.push({
            file,
            line,
            message: `malformed refusal code ${JSON.stringify(argument.text)}`,
          })
        } else {
          const previous = sites.get(argument.text)
          if (previous) {
            codes.push({
              file,
              line,
              message: `duplicate refusal code ${argument.text}; first built at ${previous.file}:${previous.line}`,
            })
          } else sites.set(argument.text, { file, line })
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return { codes, uncodedCount }
}

export function refusalCodeViolations(
  findings: RefusalCodeFindings,
  baseline: { uncodedCount: number },
): string[] {
  const rise = ratchetDecision({
    base: [
      {
        file: 'scripts/quality/refusal-code.json',
        line: 0,
        rule: 'uncoded-refusal-count',
        message: 'production uncoded refusals',
        measure: baseline.uncodedCount,
      },
    ],
    head: [
      {
        file: 'scripts/quality/refusal-code.json',
        line: 0,
        rule: 'uncoded-refusal-count',
        message: 'production uncoded refusals',
        measure: findings.uncodedCount,
      },
    ],
    change: { renames: new Map(), addedLines: new Map() },
  })
  const shrink =
    findings.uncodedCount < baseline.uncodedCount
      ? [
          `uncoded refusal baseline may only shrink; lower uncodedCount in scripts/quality/refusal-code.json from ${baseline.uncodedCount} to ${findings.uncodedCount}`,
        ]
      : []
  return [
    ...findings.codes.map(({ file, line, message }) => `${file}:${line}: ${message}`),
    ...rise.map(
      () =>
        `uncoded refusal count rose from ${baseline.uncodedCount} to ${findings.uncodedCount}; the baseline may only fall`,
    ),
    ...shrink,
  ]
}

function check(): boolean {
  const files = Object.fromEntries(
    refusalSourceFiles().map((path) => [path, readFileSync(resolve(ROOT, path), 'utf8')]),
  )
  const baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as { uncodedCount: number }
  const findings = refusalCodeFindings(files)
  const violations = refusalCodeViolations(findings, baseline)
  for (const violation of violations) console.error(violation)
  if (violations.length) return false
  console.log(`check-refusal-code: ok (${findings.uncodedCount} uncoded production refusals)`)
  return true
}

if (import.meta.main && !check()) process.exit(1)
