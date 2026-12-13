#!/usr/bin/env bun
// Every production `refusal(code, ...)` call carries a literal, well-formed, unique code. A refusal
// built without a code is a type error, because `Refusal.code` is required, so this check covers
// only what the type cannot, and only for calls to `refusal()`: a code held in a table or an object
// literal (the doc shape table in doc-lint.ts) is checked by the type alone.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as ts from 'typescript'
import {
  isRefusalCall,
  lineOf,
  productionPath,
  refusalBindings,
  refusalSourceFiles,
} from './check-refusal-remedy.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
export const REFUSAL_CODE_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*(\.[a-z0-9]+(-[a-z0-9]+)*)+$/

type RefusalCodeFinding = { file: string; line: number; message: string }

export function refusalCodeFindings(files: Readonly<Record<string, string>>): RefusalCodeFinding[] {
  const codes: RefusalCodeFinding[] = []
  const sites = new Map<string, { file: string; line: number }>()
  for (const [file, text] of Object.entries(files)) {
    if (!productionPath(file)) continue
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
    const coded = refusalBindings(file, source, new Set(['refusal']))
    const visit = (node: ts.Node): void => {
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
  return codes
}

function check(): boolean {
  const files = Object.fromEntries(
    refusalSourceFiles().map((path) => [path, readFileSync(resolve(ROOT, path), 'utf8')]),
  )
  const violations = refusalCodeFindings(files).map(
    ({ file, line, message }) => `${file}:${line}: ${message}`,
  )
  for (const violation of violations) console.error(violation)
  if (violations.length) return false
  console.log('check-refusal-code: ok')
  return true
}

if (import.meta.main && !check()) process.exit(1)
