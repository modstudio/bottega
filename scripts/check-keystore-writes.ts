import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Glob } from 'bun'
import * as ts from 'typescript'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const OWNER = 'orchestrator/src/config/keystore-switch.ts'
const KEY = 'machine.keystore'
const WRITERS = ['setMachineValue', 'deleteMachineValue']

function keyAliases(tree: ts.SourceFile): Set<string> {
  const keys = new Set<string>()
  for (const statement of tree.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (initializer && ts.isStringLiteralLike(initializer) && initializer.text === KEY)
        keys.add(name.getText(tree))
    }
  }
  return keys
}

function writerAliases(tree: ts.SourceFile): Set<string> {
  const writers = new Set(WRITERS)
  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement)) continue
    const imports = statement.importClause?.namedBindings
    if (!imports || !ts.isNamedImports(imports)) continue
    for (const { name, propertyName } of imports.elements) {
      if (propertyName && WRITERS.includes(propertyName.text)) writers.add(name.text)
    }
  }
  return writers
}

function bypasses(file: string, source: string): string[] {
  if (!source.includes(KEY)) return []
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const keys = keyAliases(tree)
  const writers = writerAliases(tree)
  const failures: string[] = []
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const {
        expression,
        arguments: [key],
      } = node
      const name = ts.isPropertyAccessExpression(expression) ? expression.name : expression
      if (
        key &&
        (keys.has(key.getText(tree)) || (ts.isStringLiteralLike(key) && key.text === KEY)) &&
        writers.has(name.getText(tree))
      ) {
        const line = tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1
        failures.push(`${file}:${line}: change ${KEY} through switchKeystore`)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return failures
}

const started = performance.now()
const failures: string[] = []
for (const file of new Glob('{cli,hub,local-stack,ops,orchestrator,shared}/**/*.ts').scanSync({
  cwd: ROOT,
})) {
  if (file === OWNER || file.includes('/node_modules/') || file.endsWith('.test.ts')) continue
  failures.push(...bypasses(file, readFileSync(`${ROOT}/${file}`, 'utf8')))
}
if (failures.length) throw new Error(failures.join('\n'))
console.log(`keystore setting has one writer (${Math.ceil(performance.now() - started)}ms)`)
