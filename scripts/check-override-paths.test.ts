import { expect, test } from 'bun:test'
import { overridePathFindings, overridePathViolations } from './check-override-paths.ts'

const CODES = new Set(['module.passable'])
const find = (files: Record<string, string>) => overridePathFindings(files, CODES)
const commandFile = (body: string, file = 'orchestrator/src/commands/example.ts') => ({
  [file]: `import { Command } from 'commander'\nconst program = new Command()\n${body}`,
})

test('a second override flag fails in every command file, hub included', () => {
  const body = `program.option('--allow-duplicate <reason>', 'x')`
  expect(find(commandFile(body)).options).toHaveLength(1)
  expect(find(commandFile(body, 'hub/src/task-cli.ts')).options).toHaveLength(1)
})

test('the o helper, hidden Option and MCP input keys are found', () => {
  const found = find({
    ...commandFile(`const x = [o('--allow-incomplete'), new Option('--bypass-x')]`),
    'orchestrator/src/mcp/example.ts': `const shape = { force_inject: z.string().optional(), reason: z.string() }`,
  })
  expect(found.options.map((finding) => finding.name).sort()).toEqual([
    '--allow-incomplete',
    '--bypass-x',
    '--force-inject',
  ])
})

test('an alias-prefixed literal and a local builder call are option definitions', () => {
  const body = `program.option('-f, --force-x <v>', 'x')\nprogram.addOption(collectedOption('--bypass-y', 'y', []))`
  expect(
    find(commandFile(body))
      .options.map((finding) => finding.name)
      .sort(),
  ).toEqual(['--bypass-y', '--force-x'])
})

test('an option literal outside the command files is not an option definition', () => {
  const files = { 'orchestrator/src/example.ts': `run('--force-x')` }
  expect(find(files).options).toEqual([])
})

test('an option reports its own line inside a chain', () => {
  const body = `program\n  .command('migrate')\n  .option('--force-x <v>', 'x')`
  expect(find(commandFile(body)).options[0]?.line).toBe(5)
})

test('MCP input keys are found under ask and the tracker mcp file', () => {
  const shape = `const shape = { force_inject: z.string() }`
  const found = find({ 'orchestrator/src/ask/a.ts': shape, 'hub/src/mcp.ts': shape })
  expect(found.options).toHaveLength(2)
})

test('a plain --force and attribution flags pass', () => {
  const body = `program.option('--force', 'x').option('--from-operator').option('--operator <n>')`
  expect(find(commandFile(body)).options).toEqual([])
})

test('an allowance file still fails on a second override command', () => {
  const body = `program.command('override')`
  expect(find(commandFile(body, 'hub/src/task-cli.ts')).options).toHaveLength(1)
})

test('a second override command fails outside the override entry', () => {
  const body = `program.command('override')`
  expect(find(commandFile(body)).options).toHaveLength(1)
  expect(find(commandFile(body, 'orchestrator/src/commands/override.ts')).options).toEqual([])
  expect(
    find(commandFile(body, 'orchestrator/src/commands/removed-pr-commands.ts')).options,
  ).toEqual([])
})

test('a passable code needs the override remedy', () => {
  const build = (call: string) =>
    find({
      'orchestrator/src/example.ts': `import { refusal } from '../../shared/refusal.ts'\n${call}`,
    }).remedies
  expect(build(`refusal('module.passable', 'no remedy')`)).toHaveLength(1)
  expect(build(`refusal('module.passable', 'with', 'fix the line')`)).toHaveLength(1)
  expect(build(`refusal('module.passable', 'with', [remedy])`)).toHaveLength(1)
  expect(build(`refusal('module.passable', 'with', overrideRemedy('module.passable'))`)).toEqual([])
  expect(
    build(`refusal('module.passable', 'with', refusalPass().remedy('module.passable'))`),
  ).toEqual([])
  expect(build(`refusal('module.other', 'not passable')`)).toEqual([])
})

test('the ratchet refuses a rise and an unrecorded fall', () => {
  const findings = find(commandFile(`program.option('--force-x')`))
  expect(overridePathViolations(findings, { count: 1 })).toEqual([])
  expect(overridePathViolations(findings, { count: 0 })).toEqual([
    'override path count rose from 0 to 1; the baseline may only fall',
  ])
  expect(overridePathViolations(findings, { count: 2 })).toEqual([
    'override path baseline may only shrink; lower count in scripts/quality/override-paths.json from 2 to 1',
  ])
})

test('the removed forceInject identifier is found in production and not in a test', () => {
  const body = `export const input = { forceInject: 'x' }`
  expect(find({ 'orchestrator/src/doc/example.ts': body }).options).toHaveLength(1)
  expect(find({ 'orchestrator/src/doc/example.test.ts': body }).options).toEqual([])
})

const forms = (body: string, file = 'orchestrator/src/example.ts') => find({ [file]: body }).forms
const names = (body: string) => forms(body).map((finding) => finding.name)

test('a hand-spelled entry form fails in a string, a template and an argv-free sentence', () => {
  expect(names(`const a = 'run the tool --override x.y --reason <why> before it'`)).toEqual([
    'entry form literal',
  ])
  expect(names(`const a = \`\${bin} --override \${code} --reason "<why>" run\``)).toEqual([
    'entry form literal',
  ])
  expect(names(`const a = 'refusing --override without --reason'`)).toEqual([])
})

test('a literal equal to a live flag declaration fails, and --reason declarations stay free', () => {
  expect(names(`program.option('--override <code>', 'x')`)).toEqual(['live flag declaration'])
  expect(names(`program.option('--disposition <how>', 'x')`)).toEqual(['live flag declaration'])
  expect(names(`program.option('--ruling <value>', 'cite a ruling')`)).toEqual([])
  expect(names(`program.option('--reason <text>', 'x')`)).toEqual([])
})

test('a removed flag name fails as a literal outside the vocabulary, and --from-operator stays free', () => {
  expect(names(`const used = '--allow-capacity-loss'`)).toEqual(['removed flag name'])
  expect(names(`const used = 'refusing --force-inject on doc set'`)).toEqual(['removed flag name'])
  expect(names(`const used = '--from-operator'`)).toEqual([])
  expect(names(`const used = '--force-injected-other'`)).toEqual([])
})

test('a second array of live or removed flag names fails', () => {
  expect(names(`const flags = ['--override', '--reason', 'x']`)).toEqual([
    'second list of override flags',
  ])
  expect(names(`const flags = ['--force-inject', '--allow-incomplete']`)).toEqual([
    'second list of removed flags',
    'removed flag name',
    'removed flag name',
  ])
  expect(names(`const verbs = ['override', 'reason']`)).toEqual([])
})

test('the vocabulary file is the one place that spells them, and a test file is not scanned', () => {
  const body = `const form = '--override x.y --reason <why>'; const flags = ['--override', '--ruling']`
  expect(forms(body, 'shared/override-vocabulary.ts')).toEqual([])
  expect(forms(body, 'orchestrator/src/example.test.ts')).toEqual([])
  expect(
    overridePathViolations(find({ 'orchestrator/src/example.ts': body }), { count: 0 }),
  ).not.toEqual([])
})

test('the bare admission decision is called only in the admission module', () => {
  const call = `const admitted = await admissionDecision(change, database)`
  const admissions = (file: string, body = call) =>
    find({ [file]: body }).admissions.map((finding) => finding.name)
  expect(admissions('orchestrator/src/pull-request/pr-admission.ts')).toEqual([])
  expect(admissions('orchestrator/src/pull-request/pr-merge.ts')).toEqual(['admissionDecision('])
  expect(
    admissions(
      'orchestrator/src/pull-request/pr-merge.ts',
      `await admission.admissionDecision(c, d)`,
    ),
  ).toEqual(['admissionDecision('])
  expect(
    admissions(
      'orchestrator/src/pull-request/pr-merge.ts',
      `await admitChangeAtActivePolicy(c, d)`,
    ),
  ).toEqual([])
  expect(admissions('orchestrator/src/pull-request/pr-merge.test.ts')).toEqual([])
  expect(
    overridePathViolations(find({ 'orchestrator/src/pull-request/pr-merge.ts': call }), {
      count: 0,
    }),
  ).not.toEqual([])
})
