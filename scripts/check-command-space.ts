import { fileURLToPath } from 'node:url'
import { GROUPS, ROUTES, resolveRoute } from '../cli/routes.ts'
import { program as hub } from '../hub/src/cli-program.ts'
import { program as orch } from '../orchestrator/src/cli/program.ts'
import { PLATFORM_SLUG } from '../shared/brand.ts'
import { commandSpaces } from '../shared/command-space.ts'
import { gitAt } from '../shared/git.ts'
import { documentationInventory } from './command-descriptions.ts'
import baseline from './command-space-baseline.json'

const inventory = documentationInventory(GROUPS, ROUTES, { hub, orch })
const paths = inventory.commands.map(({ spelling }) => spelling.slice(PLATFORM_SLUG.length + 1))
const parents = new Set(paths.map((path) => path.slice(0, path.lastIndexOf(' '))))

const failures = paths
  .filter((path) => !parents.has(path) && !commandSpaces[path] && !baseline.includes(path))
  .map((path) => `${path} needs a command space declaration`)
for (const path of Object.keys(commandSpaces)) {
  const resolved = resolveRoute(path.split(' '))
  if (!resolved || (resolved.route.owner !== 'orch' && resolved.route.owner !== 'hub')) continue
  let command: typeof orch | undefined = resolved.route.owner === 'orch' ? orch : hub
  for (const name of [...(resolved.route.argv ?? []), ...resolved.rest])
    command = command?.commands.find(
      (child) => child.name() === name || child.aliases().includes(name),
    )
  if (command?.options.some(({ long }) => long === '--space'))
    failures.push(`${path} declares its own --space option`)
}
for (const { kind, spelling } of inventory.units) {
  if (kind !== 'option' || !spelling.endsWith(' --space')) continue
  const path = spelling.slice(PLATFORM_SLUG.length + 1, -' --space'.length)
  if (commandSpaces[path]) failures.push(`${path} declares its own --space option`)
}
for (const path of baseline) {
  if (commandSpaces[path]) failures.push(`${path} has moved and must leave the baseline`)
  else if (!paths.includes(path) || parents.has(path))
    failures.push(`${path} is no longer a leaf and must leave the baseline`)
}
const base = Bun.argv.find((argument) => argument.startsWith('--base='))?.slice('--base='.length)
if (base) {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const commit = gitAt(root, ['rev-parse', '--verify', `${base}^{commit}`])
  if (commit.code !== 0) throw new Error(`cannot resolve check base ${base}`)
  const previousPath = `${commit.stdout.trim()}:scripts/command-space-baseline.json`
  if (gitAt(root, ['cat-file', '-e', previousPath]).code === 0) {
    const previous = gitAt(root, ['show', previousPath])
    if (previous.code !== 0) throw new Error(`cannot read ${previousPath}`)
    const previousPaths = new Set<string>(JSON.parse(previous.stdout))
    for (const path of baseline)
      if (!previousPaths.has(path))
        failures.push(`${path} cannot be added to the command space baseline`)
  }
}
if (failures.length) {
  console.error(failures.join('\n'))
  process.exitCode = 1
}
