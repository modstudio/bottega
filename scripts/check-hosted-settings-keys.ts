#!/usr/bin/env bun
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import {
  HOSTED_MCP_SETTING_KEYS,
  PROJECT_SETTING_COLUMNS,
  PROJECT_SETTINGS_NOT_IMPORTED,
} from '../orchestrator/src/record/record-project-columns.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
const SETTINGS_FILE = 'orchestrator/src/project/project-settings.ts'
const COLUMNS_FILE = 'orchestrator/src/record/record-project-columns.ts'

export type SettingsKeys = { top: string[]; mcp: string[] }
export type HostedAcceptedKeys = { top: string[]; mcp: string[] }

function propertyName(member: ts.TypeElement): string | null {
  if (!ts.isPropertySignature(member)) return null
  return ts.isIdentifier(member.name) || ts.isStringLiteral(member.name) ? member.name.text : null
}

function memberNames(members: ts.NodeArray<ts.TypeElement>): string[] {
  return members.flatMap((member) => propertyName(member) ?? [])
}

/** Adapter: the keys the `ProjectSettings` type declares, top level and under `mcp`. */
export function declaredSettingsKeys(path: string, text: string): SettingsKeys | null {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  for (const statement of source.statements) {
    if (!ts.isTypeAliasDeclaration(statement) || statement.name.text !== 'ProjectSettings') continue
    if (!ts.isTypeLiteralNode(statement.type)) return null
    const mcp = statement.type.members.find((member) => propertyName(member) === 'mcp')
    const mcpType = mcp && ts.isPropertySignature(mcp) ? mcp.type : undefined
    return {
      top: memberNames(statement.type.members),
      mcp: mcpType && ts.isTypeLiteralNode(mcpType) ? memberNames(mcpType.members) : [],
    }
  }
  return null
}

/** Pure decision: every declared settings key must be one the hosted reader accepts. */
export function hostedSettingsKeyViolations(
  declared: SettingsKeys,
  accepted: HostedAcceptedKeys,
): string[] {
  const top = declared.top
    .filter((key) => !accepted.top.includes(key))
    .map(
      (key) =>
        `${SETTINGS_FILE}: ProjectSettings declares '${key}', which the hosted reader rejects as an unmapped settings key; add it to PROJECT_SETTING_COLUMNS or PROJECT_SETTINGS_NOT_IMPORTED in ${COLUMNS_FILE}, or remove it from ProjectSettings`,
    )
  const mcp = declared.mcp
    .filter((key) => !accepted.mcp.includes(key))
    .map(
      (key) =>
        `${SETTINGS_FILE}: ProjectSettings.mcp declares '${key}', which the hosted reader rejects as an unmapped settings.mcp key; add it to HOSTED_MCP_SETTING_KEYS in ${COLUMNS_FILE} (and a column for it), or remove it from ProjectSettings.mcp`,
    )
  return [...top, ...mcp]
}

/** Adapter: the violations of the real tree, or null when ProjectSettings cannot be read. */
export function realTreeViolations(): { declared: SettingsKeys; violations: string[] } | null {
  const text = readFileSync(join(ROOT, SETTINGS_FILE), 'utf8')
  const declared = declaredSettingsKeys(SETTINGS_FILE, text)
  if (!declared) return null
  const violations = hostedSettingsKeyViolations(declared, {
    top: [
      ...Object.keys(PROJECT_SETTING_COLUMNS),
      ...PROJECT_SETTINGS_NOT_IMPORTED.map(({ key }) => key),
    ],
    mcp: [...HOSTED_MCP_SETTING_KEYS],
  })
  return { declared, violations }
}

function run(): number {
  const startedAt = performance.now()
  const checked = realTreeViolations()
  if (!checked) {
    console.error(
      `${SETTINGS_FILE}: no object-literal 'type ProjectSettings' found; keep it a type alias over an object literal or update scripts/check-hosted-settings-keys.ts`,
    )
    return 1
  }
  const { declared, violations } = checked
  for (const violation of violations) console.error(violation)
  if (violations.length > 0) return 1
  console.log(
    `check-hosted-settings-keys: ok (${declared.top.length} settings keys, ${declared.mcp.length} mcp keys; ${(performance.now() - startedAt).toFixed(1)}ms)`,
  )
  return 0
}

if (import.meta.main) process.exit(run())
