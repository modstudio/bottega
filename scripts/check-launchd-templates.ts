import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MAINTENANCE_SCHEDULE_PLACEHOLDERS } from '../orchestrator/src/setup/setup-schedule-policy.ts'
import { minutesOfDay } from '../orchestrator/src/spare/spare-decisions.ts'
import { type BoundedResult, startBoundedSync } from '../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../shared/brand.ts'
import { exitUnchecked } from '../shared/check-execution.ts'
import {
  FIX_DEFECT_BACKSTOP_SECONDS,
  LAUNCH_AGENT_PLACEHOLDERS,
  MONITOR_BACKSTOP_SECONDS,
} from '../shared/launch-agent-render.ts'
import { LAUNCHD_TEMPLATE_OWNERS } from '../shared/launchd-owners.ts'
import { readMachineValue } from '../shared/machine-config.ts'
import {
  LAUNCHD_ONLY_LABELS,
  LAUNCHD_TEMPLATE_PATHS,
  SYSTEMD_TEMPLATE_DIRECTORY,
  SYSTEMD_UNIT_SUFFIXES,
  SYSTEMD_UNITS,
} from '../shared/schedule-policy.ts'
import {
  RECORD_SYNC_PENDING_MARKER,
  recordSyncQueueDirectory,
  STATE_HOME_ENV,
} from '../shared/state-directory.ts'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const templateDirectories = LAUNCHD_TEMPLATE_OWNERS.map((owner) => ({
  directory: `${owner.concern}/${owner.directory}`,
  concern: join(repositoryRoot, owner.concern),
  installer: owner.command,
}))

const mappedSystemdUnits = new Set(Object.values(SYSTEMD_UNITS).flat())

export function systemdTemplateMappingErrors(names: readonly string[]): string[] {
  const diskUnits = names.filter((name) =>
    SYSTEMD_UNIT_SUFFIXES.some((suffix) => name.endsWith(suffix)),
  )
  return [
    ...diskUnits
      .filter((name) => !mappedSystemdUnits.has(name))
      .map((name) => `${SYSTEMD_TEMPLATE_DIRECTORY}/${name}: systemd unit is not in SYSTEMD_UNITS`),
    ...[...mappedSystemdUnits]
      .filter((name) => !diskUnits.includes(name))
      .map((name) => `${SYSTEMD_TEMPLATE_DIRECTORY}/${name}: mapped systemd unit file is missing`),
  ]
}

/** Refuse a launchd label without exactly one systemd mapping or launchd-only reason. */
export function launchdCoverageErrors(
  labels: readonly string[],
  systemdLabels: ReadonlySet<string>,
  launchdOnlyLabels: Readonly<Record<string, string>>,
): string[] {
  const templates = new Set(labels)
  const errors: string[] = []
  for (const label of labels) {
    const systemd = systemdLabels.has(label)
    const launchdOnly = Object.hasOwn(launchdOnlyLabels, label)
    if (!systemd && !launchdOnly) {
      errors.push(
        `${label}: launchd template has no Linux disposition; add a SYSTEMD_UNITS entry or a LAUNCHD_ONLY_LABELS entry with a reason`,
      )
    } else if (systemd && launchdOnly) {
      errors.push(
        `${label}: launchd template is in both SYSTEMD_UNITS and LAUNCHD_ONLY_LABELS; remove one entry`,
      )
    }
  }
  for (const [label, reason] of Object.entries(launchdOnlyLabels)) {
    if (!reason.trim()) errors.push(`${label}: LAUNCHD_ONLY_LABELS reason must not be empty`)
    if (!templates.has(label)) {
      errors.push(`${label}: LAUNCHD_ONLY_LABELS entry names no launchd template; remove the entry`)
    }
  }
  return errors
}

export function launchdPreflight(
  labels: readonly string[],
  systemdLabels: ReadonlySet<string>,
  launchdOnlyLabels: Readonly<Record<string, string>>,
  tools: { plutil: string | null; plistutil: string | null },
):
  | { kind: 'coverage-errors'; errors: string[] }
  | { kind: 'validator-unavailable' }
  | { kind: 'ready'; tool: PlistTool } {
  const errors = launchdCoverageErrors(labels, systemdLabels, launchdOnlyLabels)
  if (errors.length > 0) return { kind: 'coverage-errors', errors }
  if (tools.plutil) return { kind: 'ready', tool: { kind: 'plutil', path: tools.plutil } }
  if (tools.plistutil) return { kind: 'ready', tool: { kind: 'plistutil', path: tools.plistutil } }
  return { kind: 'validator-unavailable' }
}

const stateHomeExemptions = new Map<string, string>([
  [
    'ops/launchd/com.user.brew-auto-upgrade.plist.template',
    'runs Homebrew only; never opens a platform store',
  ],
  [
    'ops/launchd/com.user.docker-prune.plist.template',
    'runs Docker only; never opens a platform store',
  ],
  [
    'ops/launchd/com.user.record-tunnel.plist.template',
    'runs flyctl only; never opens a platform store',
  ],
  ['ops/systemd/record-tunnel.service', 'runs flyctl only; never opens a platform store'],
])

/** Every `__NAME__` placeholder the text mentions, in first-seen order. */
export function templatePlaceholders(text: string): string[] {
  return [...new Set(text.match(/__[A-Z0-9_]+__/g) ?? [])]
}

function rendererInvocations(script: string): string[][] {
  return script
    .replaceAll(/\\\r?\n/g, ' ')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) =>
      (line.match(/"(?:[^"\\]|\\.)*"|'[^']*'|\S+/g) ?? []).map((token) =>
        /^(["']).*\1$/.test(token) ? token.slice(1, -1) : token,
      ),
    )
    .filter(
      (tokens) =>
        tokens[0] === 'bun' &&
        tokens[1] === '--no-env-file' &&
        tokens[2]?.endsWith('shared/launch-agent-render.ts'),
    )
}

/** The literal shell expressions paired with placeholders in renderer calls. */
export function installerPlaceholderValues(script: string): Map<string, string> {
  const values = new Map<string, string>()
  for (const tokens of rendererInvocations(script)) {
    for (let index = 5; index + 1 < tokens.length; index += 2) {
      const placeholder = tokens[index]!
      if (/^__[A-Z0-9_]+__$/.test(placeholder)) values.set(placeholder, tokens[index + 1]!)
    }
  }
  return values
}

/** The placeholders an installer's substitution rules cover. */
export function installerPlaceholders(script: string): Set<string> {
  return new Set(installerPlaceholderValues(script).keys())
}

/** Explicit installer pairs plus defaults supplied by the renderer CLI itself. */
export function installerRenderRules(script: string): Set<string> {
  const rules = installerPlaceholders(script)
  if (rendererInvocations(script).length > 0) {
    rules.add('__MONITOR_BACKSTOP_SECONDS__')
    rules.add('__FIX_DEFECT_BACKSTOP_SECONDS__')
  }
  return rules
}

/**
 * Template placeholders the installer that renders them has no rule for. A
 * placeholder with no rule is installed literally - inside an `<integer>` that
 * launchd then refuses - so the gate must fail on it instead of substituting a
 * value of its own and passing a plist the installer could never produce.
 */
export function missingInstallRules(input: {
  templateName: string
  templateText: string
  installerName: string
  installRules: ReadonlySet<string>
}): string[] {
  return templatePlaceholders(input.templateText)
    .filter((placeholder) => !input.installRules.has(placeholder))
    .map(
      (placeholder) =>
        `${input.templateName}: placeholder ${placeholder} has no rule in ${input.installerName}`,
    )
}

/**
 * A scheduled job must resolve the tools in the user's own bin directory ahead of the
 * system's: an older /usr/bin/git refuses repositories the newer one wrote. launchd keeps
 * the Homebrew and /usr/local entries first.
 */
export function servicePathOrderViolations(name: string, template: string): string[] {
  const launchd = name.endsWith('.plist.template')
  const value = launchd
    ? template.match(/<key>PATH<\/key>\s*<string>([^<]*)<\/string>/)?.[1]
    : template.match(/^Environment="PATH=([^"]*)"$/m)?.[1]
  if (value === undefined) return []
  const entries = value.split(':')
  const own = entries.indexOf('__HOME__/.local/bin')
  const mayPrecede = (entry: string) => launchd && /^\/(opt\/homebrew|usr\/local)\//.test(entry)
  if (own >= 0 && entries.slice(0, own).every(mayPrecede)) return []
  const where = launchd ? 'after the Homebrew and /usr/local entries' : 'first'
  return [
    `${name}: PATH must put __HOME__/.local/bin before every system entry such as /usr/bin; move it ${where}`,
  ]
}

/** The hour and minute an `HH:MM` clock value names, or null when malformed. */
export function clockParts(value: string): { hour: number; minute: number } | null {
  try {
    const minutes = minutesOfDay(value)
    return { hour: Math.floor(minutes / 60), minute: minutes % 60 }
  } catch {
    return null
  }
}

function objectValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function calendarIntervalsHaveIntegerFields(value: unknown): boolean {
  const intervals = Array.isArray(value) ? value : [value]
  return (
    intervals.length > 0 &&
    intervals.every(
      (interval) =>
        objectValue(interval) &&
        Object.values(interval).every((part) => typeof part === 'number' && Number.isInteger(part)),
    )
  )
}

/** Type errors in launchd fields whose plist shape controls scheduling. */
export function launchdFieldTypeViolations(plist: unknown, name: string): string[] {
  if (!objectValue(plist)) return [`${name}: rendered plist root must be a dictionary`]
  const errors: string[] = []
  for (const key of ['QueueDirectories', 'WatchPaths'] as const) {
    if (!(key in plist)) continue
    const value = plist[key]
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
      errors.push(`${name}: ${key} must be an array of strings`)
    }
  }
  for (const key of ['StartInterval', 'ThrottleInterval'] as const) {
    if (!(key in plist)) continue
    if (typeof plist[key] !== 'number' || !Number.isInteger(plist[key])) {
      errors.push(`${name}: ${key} must be an integer`)
    }
  }
  if ('StartCalendarInterval' in plist) {
    if (!calendarIntervalsHaveIntegerFields(plist.StartCalendarInterval)) {
      errors.push(
        `${name}: StartCalendarInterval must be a dictionary or array of dictionaries with integer fields`,
      )
    }
  }
  return errors
}

/**
 * The value each placeholder is rendered with for the lint. Anything launchd
 * reads as a number comes from the same source the installer reads, so the lint
 * render and the install render cannot disagree.
 */
type LaunchAgentPlaceholder = (typeof LAUNCH_AGENT_PLACEHOLDERS)[number]

function lintValues(concern: string): Record<LaunchAgentPlaceholder, string | null> {
  const spare = clockParts(readMachineValue('spare.start_time'))
  const stateHome = `/tmp/${PLATFORM_SLUG}-state`
  return {
    __INSTALL_ROOT__: repositoryRoot,
    __BOTTEGA_BIN__: join(repositoryRoot, 'bin', PLATFORM_SLUG),
    __PLATFORM_SLUG__: PLATFORM_SLUG,
    __CONCERN__: concern,
    __HOME__: '/tmp',
    __STATE_HOME_ENV__: `${PLATFORM_SLUG.toUpperCase()}_STATE_HOME`,
    __STATE_HOME__: stateHome,
    __RECORD_SYNC_QUEUE__: recordSyncQueueDirectory({ [STATE_HOME_ENV]: stateHome }),
    __RECORD_SYNC_MARKER__: RECORD_SYNC_PENDING_MARKER,
    __MONITOR_BACKSTOP_SECONDS__: String(MONITOR_BACKSTOP_SECONDS),
    __FIX_DEFECT_BACKSTOP_SECONDS__: String(FIX_DEFECT_BACKSTOP_SECONDS),
    __FLYCTL__: '/usr/bin/true',
    __SPARE_START_HOUR__: spare ? String(spare.hour) : null,
    __SPARE_START_MINUTE__: spare ? String(spare.minute) : null,
    __RECORD_TUNNEL_APP__: 'example-record',
    __RECORD_TUNNEL_LOCAL_PORT__: '15432',
    __RECORD_TUNNEL_REMOTE_PORT__: '5432',
    __HUB_PORT__: '7778',
    __HUB_HOSTED_URL__: 'https://hub.example',
  }
}

type TemplateFact = { concern: string; installer: string; name: string }

/** Every checked-in launchd template, with the installer that renders it. */
function discoverTemplates(): TemplateFact[] {
  const launchdTemplates = templateDirectories.flatMap(({ directory, concern, installer }) =>
    readdirSync(join(repositoryRoot, directory))
      .filter((name) => name.endsWith('.plist.template'))
      .map((name) => ({ concern, installer, name: join(directory, name) })),
  )
  const systemdTemplates = readdirSync(join(repositoryRoot, SYSTEMD_TEMPLATE_DIRECTORY))
    .filter((name) => SYSTEMD_UNIT_SUFFIXES.some((suffix) => name.endsWith(suffix)))
    .map((name) => ({
      concern: join(repositoryRoot, 'ops'),
      installer: 'orchestrator/src/setup/setup-systemd-schedules.ts',
      name: join(SYSTEMD_TEMPLATE_DIRECTORY, name),
    }))
  return [...launchdTemplates, ...systemdTemplates].sort((left, right) =>
    left.name.localeCompare(right.name),
  )
}

export type PlistTool = { kind: 'plutil' | 'plistutil'; path: string }

type PlistRunner = (argv: readonly string[]) => BoundedResult
type RenderedPlistInput = { name: string; path: string; tool: PlistTool }

function plistConversionArgv(tool: PlistTool, path: string): string[] {
  return tool.kind === 'plutil'
    ? [tool.path, '-convert', 'json', '-o', '-', path]
    : [tool.path, '-i', path, '-f', 'json', '-o', '-']
}

function checkRenderedPlutil(input: RenderedPlistInput, run: PlistRunner): string[] {
  const errors: string[] = []
  const lint = run([input.tool.path, '-lint', input.path])
  if (lint.exitCode !== 0) {
    errors.push(`${input.name}: launchd template failed plutil -lint`)
    const detail = lint.stdout.toString() + lint.stderr.toString()
    if (detail.trim()) errors.push(detail.trim())
    return errors
  }
  const jsonResult = run(plistConversionArgv(input.tool, input.path))
  if (jsonResult.exitCode !== 0) {
    errors.push(`${input.name}: rendered launchd template could not be parsed as JSON`)
  } else {
    try {
      errors.push(
        ...launchdFieldTypeViolations(JSON.parse(jsonResult.stdout.toString()), input.name),
      )
    } catch {
      errors.push(`${input.name}: rendered launchd template produced invalid JSON`)
    }
  }
  const programResult = run([input.tool.path, '-extract', 'ProgramArguments.0', 'raw', input.path])
  const program = programResult.stdout.toString().trim()
  if (programResult.exitCode !== 0 || !program) {
    errors.push(`${input.name}: launchd template has no first program argument`)
  } else if (!existsSync(program)) {
    errors.push(`${input.name}: launchd program does not exist: ${program}`)
  }
  return errors
}

function checkRenderedPlistutil(input: RenderedPlistInput, run: PlistRunner): string[] {
  const errors: string[] = []
  const conversion = run(plistConversionArgv(input.tool, input.path))
  if (conversion.exitCode !== 0) {
    errors.push(`${input.name}: launchd template failed ${input.tool.kind} JSON conversion`)
    const detail = conversion.stdout + conversion.stderr
    if (detail.trim()) errors.push(detail.trim())
    return errors
  }
  let plist: unknown
  try {
    plist = JSON.parse(conversion.stdout)
  } catch {
    return [`${input.name}: rendered launchd template produced invalid JSON`]
  }
  errors.push(...launchdFieldTypeViolations(plist, input.name))
  const program =
    objectValue(plist) &&
    Array.isArray(plist.ProgramArguments) &&
    typeof plist.ProgramArguments[0] === 'string'
      ? plist.ProgramArguments[0].trim()
      : ''
  if (!program) {
    errors.push(`${input.name}: launchd template has no first program argument`)
  } else if (!existsSync(program)) {
    errors.push(`${input.name}: launchd program does not exist: ${program}`)
  }
  return errors
}

/** Validate one rendered plist and check that its first program argument exists. */
export function checkRenderedPlist(
  input: RenderedPlistInput,
  run: PlistRunner = (argv) => startBoundedSync(argv, { budget: 'process-table' }),
): string[] {
  return input.tool.kind === 'plutil'
    ? checkRenderedPlutil(input, run)
    : checkRenderedPlistutil(input, run)
}

/**
 * Check one template against the installer that renders it: the state-home
 * entry, a substitution rule for every placeholder, and the lint of the render
 * that installer's rules actually produce.
 */
function checkTemplate(input: {
  fact: TemplateFact
  tool: PlistTool
  renderedDirectory: string
}): string[] {
  const { concern, installer, name } = input.fact
  const errors: string[] = []
  const template = readFileSync(join(repositoryRoot, name), 'utf8')
  const systemd = name.startsWith(`${SYSTEMD_TEMPLATE_DIRECTORY}/`)
  const hasStateHome = systemd
    ? template.includes('Environment="__STATE_HOME_ENV__=__STATE_HOME__"')
    : template.includes('<key>__STATE_HOME_ENV__</key>')
  const requiresStateHome = !systemd || name.endsWith('.service')
  if (requiresStateHome && !stateHomeExemptions.has(name) && !hasStateHome) {
    errors.push(`${name}: launchd template is missing the state-home environment entry`)
  }
  errors.push(
    ...missingInstallRules({
      templateName: name,
      templateText: template,
      installerName: installer,
      installRules: systemd
        ? new Set(MAINTENANCE_SCHEDULE_PLACEHOLDERS)
        : installerRenderRules(readFileSync(join(repositoryRoot, installer), 'utf8')),
    }),
  )
  const policyLabel = Object.entries(LAUNCHD_TEMPLATE_PATHS).find(([, path]) => path === name)?.[0]
  if (policyLabel) {
    errors.push(
      ...missingInstallRules({
        templateName: name,
        templateText: template,
        installerName: 'orchestrator/src/setup/setup-schedule-policy.ts',
        installRules: new Set(MAINTENANCE_SCHEDULE_PLACEHOLDERS),
      }),
    )
  }
  let rendered = template
  const values = lintValues(concern)
  for (const placeholder of templatePlaceholders(template)) {
    const value = LAUNCH_AGENT_PLACEHOLDERS.includes(placeholder as LaunchAgentPlaceholder)
      ? values[placeholder as LaunchAgentPlaceholder]
      : null
    if (value === null) {
      errors.push(`${name}: no lint value for placeholder ${placeholder}`)
      continue
    }
    rendered = rendered.replaceAll(placeholder, value)
  }
  const path = join(input.renderedDirectory, name.replaceAll('/', '-').replace(/\.template$/, ''))
  writeFileSync(path, rendered)
  if (!systemd) errors.push(...checkRenderedPlist({ name, path, tool: input.tool }))
  return errors
}

/** Every state-home exemption must state a reason and name a real template. */
function checkStateHomeExemptions(names: readonly string[]): string[] {
  const errors: string[] = []
  for (const [name, reason] of stateHomeExemptions) {
    if (!reason.trim()) {
      errors.push(`${name}: state-home exemption must state a reason`)
    } else if (!names.includes(name)) {
      errors.push(`${name}: state-home exemption names no launchd template`)
    }
  }
  return errors
}

function main(): void {
  const templates = discoverTemplates()
  // Judged before the plist validator preflight, which this text check does not need.
  const pathErrors = templates.flatMap(({ name }) =>
    servicePathOrderViolations(name, readFileSync(join(repositoryRoot, name), 'utf8')),
  )
  if (pathErrors.length > 0) {
    for (const error of pathErrors) console.error(error)
    process.exit(1)
  }
  const launchdLabels = templates
    .map(({ name }) => name)
    .filter((name) => name.endsWith('.plist.template'))
    .map((name) =>
      name
        .split('/')
        .at(-1)!
        .replace(/\.plist\.template$/, ''),
    )
  const preflight = launchdPreflight(
    launchdLabels,
    new Set(Object.keys(SYSTEMD_UNITS)),
    LAUNCHD_ONLY_LABELS,
    { plutil: Bun.which('plutil'), plistutil: Bun.which('plistutil') },
  )
  if (preflight.kind === 'coverage-errors') {
    for (const error of preflight.errors) console.error(error)
    process.exit(1)
  }
  if (preflight.kind === 'validator-unavailable') {
    const install =
      process.platform === 'linux' ? 'sudo apt install libplist-utils' : 'xcode-select --install'
    exitUnchecked(
      `no plist validator (plutil or plistutil) on PATH; install a plist validator with: ${install}`,
    )
  }

  const tool = preflight.tool
  const renderedDirectory = mkdtempSync(join(tmpdir(), `${PLATFORM_SLUG}-launchd-lint-`))
  let errors: string[] = []
  try {
    for (const fact of templates) {
      errors = errors.concat(checkTemplate({ fact, tool, renderedDirectory }))
    }
    errors = errors.concat(
      systemdTemplateMappingErrors(readdirSync(join(repositoryRoot, SYSTEMD_TEMPLATE_DIRECTORY))),
    )
    errors = errors.concat(checkStateHomeExemptions(templates.map((template) => template.name)))
  } finally {
    rmSync(renderedDirectory, { recursive: true, force: true })
  }

  for (const error of errors) console.error(error)
  if (errors.length > 0) process.exit(1)
}

if (import.meta.main) main()
