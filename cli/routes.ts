import { renderOverrideEntry } from '../shared/override-vocabulary.ts'
import { TASK_CLOSED_WITH_RESIDUE_EXIT_CODE } from '../shared/task-close-exit.ts'

type RouteOwner = 'orch' | 'hub' | 'local' | 'composite' | 'outbox' | 'storage'

export const HAND_PARSED_OWNERS: ReadonlySet<RouteOwner> = new Set([
  'local',
  'outbox',
  'composite',
  'storage',
])

export type CommandRoute = {
  command: readonly string[]
  owner: RouteOwner
  argv?: readonly string[]
  composite?: readonly {
    owner: 'orch' | 'hub'
    argv: readonly string[]
    label: string
    options?: Readonly<Record<string, boolean>>
    fixedArguments?: readonly string[]
    continueOnExitCodes?: readonly number[]
  }[]
  /** Leading non-option arguments forwarded to every composite part. */
  positionals?: readonly string[]
  /** Composite options that form part of the required public invocation. */
  requiredOptions?: readonly string[]
  continueOnFailure?: boolean
  description?: string
  options?: readonly {
    flags: string
    description: string
  }[]
  hidden?: boolean
}

export const GROUPS = [
  ['run', 'dispatch and inspect runs'],
  ['session', 'architect session lifecycle'],
  ['question', 'open worker questions and rulings'],
  ['score', 'verdicts on runs'],
  ['override', 'recorded overrides and their report'],
  ['review', 'review runs, lenses, tiers, and confinement'],
  ['workflow', 'workflows and their cursors'],
  ['task', 'tasks and task documents'],
  ['note', 'observations and their lifecycle'],
  ['config', 'typed configuration values'],
  ['change', 'hosted lifecycle changes'],
  ['credential', 'manage typed provider credentials'],
  ['report', 'reports'],
  ['board', "the architects' board"],
  ['doc', 'documents, canon, code search, and ports'],
  ['project', 'the project register'],
  ['tree', 'worktrees and branches'],
  ['pr', 'pull requests'],
  ['gate', 'gates and mechanical checks'],
  ['lineage', 'commit lineage and evidence coverage'],
  ['release', 'releases and rungs'],
  ['record', 'the hosted record and outbox'],
  ['agent', 'agents, jobs, and routing'],
  ['dashboard', 'the local dashboard'],
  ['machine', 'set up and maintain this machine'],
  ['mcp', 'model-context-protocol services'],
] as const

/** Owner commands intentionally kept behind composed front-door behavior. */
export const HIDDEN_OWNER_COMMANDS = {
  orch: ['storage'],
  hub: [],
} as const

const route = (
  command: string,
  owner: 'orch' | 'hub',
  argv: string,
  description?: string,
): CommandRoute => ({
  command: command.split(' '),
  owner,
  argv: argv.split(' '),
  ...(description === undefined ? {} : { description }),
})

export const ROUTES = (
  [
    route('run start', 'orch', 'do'),
    route('run show', 'orch', 'run'),
    route('run list', 'orch', 'runs'),
    route('run identity-map', 'orch', 'run-identities'),
    route('run link-tasks', 'orch', 'link-tasks'),
    route('question identity-map', 'orch', 'question-identities'),
    ...[
      'diff',
      'state',
      'search',
      'tell',
      'relay',
      'waiting',
      'peek',
      'result',
      'finish',
      'wait',
      'retry',
      'continue',
      'stop',
      'abandon',
      'discard',
      'close-out',
      'spawns',
      'reconcile',
    ].map((name) => route(`run ${name}`, 'orch', name)),
    route('question inbox', 'orch', 'inbox'),
    route('question answer', 'orch', 'answer'),
    route('question close', 'orch', 'question close'),
    route('question ruling', 'orch', 'ruling'),
    route('question stats', 'hub', 'rulings'),
    route('score recalibrate', 'orch', 'recalibrate'),
    route('score pending', 'orch', 'pending'),
    route('score', 'orch', 'score'),
    route('override', 'orch', 'override'),
    route('review lens', 'orch', 'lens'),
    route('review confinement', 'orch', 'confinement'),
    route('review', 'orch', 'review'),
    route(
      'workflow fix-defect',
      'orch',
      'fix-defect',
      'dispatch filed defect issues or list those waiting',
    ),
    route('workflow epic', 'orch', 'epic', 'show the scoreboard for an epic and its child tasks'),
    route('workflow', 'orch', 'workflow'),
    route('task recent', 'hub', 'tasks'),
    {
      command: ['task', 'close'],
      owner: 'composite',
      description:
        'close a task, release its claims, prune its branches, and clear its stored context',
      positionals: ['key'],
      composite: [
        {
          owner: 'hub',
          argv: ['task', 'close'],
          label: 'task close',
          options: { '--project': true, '--keep-branches': false, '--abandon': true },
          continueOnExitCodes: [TASK_CLOSED_WITH_RESIDUE_EXIT_CODE],
        },
        {
          owner: 'orch',
          argv: ['context', 'clear'],
          label: 'task context clear',
          fixedArguments: ['--task'],
          options: {},
        },
      ],
    },
    route('task', 'hub', 'task'),
    route('note new', 'hub', 'note new'),
    route('note', 'hub', 'note'),
    route('config', 'orch', 'config'),
    route('change show', 'orch', 'change show'),
    route('change', 'orch', 'change'),
    route('credential', 'orch', 'credential'),
    route('report', 'hub', 'report'),
    route('board', 'orch', 'board'),
    route('doc subject', 'orch', 'subject'),
    route('doc canon', 'orch', 'canon'),
    route('doc code', 'orch', 'code'),
    route('doc port', 'orch', 'port'),
    route(
      'doc reference publish',
      'orch',
      'reference publish',
      'publish the generated command reference',
    ),
    route('doc', 'orch', 'doc'),
    {
      command: ['project', 'purge'],
      owner: 'composite',
      description: 'purge a project from the hosted record and this machine stores',
      positionals: ['name'],
      requiredOptions: ['--confirm <name>'],
      composite: [
        {
          owner: 'orch',
          argv: ['project', 'purge'],
          label: 'hosted and orchestrator purge',
          options: { '--confirm': true },
        },
        {
          owner: 'hub',
          argv: ['project-purge'],
          label: 'hub purge',
          options: { '--confirm': true },
        },
        {
          owner: 'orch',
          argv: ['project-purge-remove'],
          label: 'register removal',
          options: { '--confirm': true },
        },
      ],
    },
    route('project', 'orch', 'project'),
    route('session', 'orch', 'session'),
    route('tree branch', 'orch', 'branches'),
    route('tree', 'orch', 'tree'),
    route('pr', 'orch', 'pr'),
    route('gate check', 'orch', 'check'),
    route('gate ratchet', 'orch', 'ratchet'),
    route('lineage check', 'orch', 'lineage check'),
    route('gate enforcement', 'orch', 'enforcement'),
    route('gate board-head', 'orch', 'board-head'),
    route('gate test-substance', 'orch', 'test-substance'),
    route('gate hub-import', 'orch', 'hub-import'),
    route('gate', 'orch', 'gate'),
    route('release run', 'orch', 'release'),
    {
      ...route(
        'release check',
        'orch',
        'release check',
        'validate the tag, released client contract, tracked rungs, and release binary working-directory isolation',
      ),
      options: [
        {
          flags: '--skip-client-contract-drift',
          description: 'skip comparing the released and current client contracts',
        },
      ],
    },
    route('release log', 'orch', 'release log'),
    route(
      'release rungs',
      'orch',
      'release rungs',
      'generate the tracked release-rung snapshot from the project register',
    ),
    {
      command: ['record', 'sync'],
      owner: 'composite',
      description: 'incrementally synchronize both records; --since rebuilds the hub window',
      composite: [
        {
          owner: 'orch',
          argv: ['sync'],
          label: 'orchestrator sync',
          options: { '--backfill': false },
        },
        {
          owner: 'hub',
          argv: ['collect'],
          label: 'hub collection',
          options: { '--since': true, '--only': true },
        },
      ],
    },
    route(
      'record pull',
      'hub',
      'collect',
      'incrementally ingest every source; --since rebuilds a window',
    ),
    route('record lease', 'hub', 'lease', 'show the current local collect lease'),
    route('record collector-legs', 'hub', 'collector-legs', 'show persisted collector-leg state'),
    route('record push', 'orch', 'sync', "push this machine's orchestrator record"),
    route(
      'record outbox trace',
      'hub',
      'outbox trace',
      'list non-trivial delivery outcomes, newest first',
    ),
    {
      command: ['record', 'outbox'],
      owner: 'outbox',
      description: 'inspect and retry pending record writes',
      options: [
        { flags: '--json', description: 'print entries as JSON' },
        { flags: '--limit <n>', description: 'return at most n entries (default 50, max 500)' },
        { flags: '--after <id>', description: 'continue after an owner-qualified entry id' },
      ],
    },
    route('record', 'orch', 'record'),
    route('agent show', 'orch', 'agent show'),
    route('agent add', 'orch', 'agent add'),
    route(
      'agent set',
      'orch',
      'agent set',
      'change one agent registration; a change that leaves a job with no eligible agent is refused, and the user passes it by placing the entry before the verb: ' +
        renderOverrideEntry({
          code: 'agent.capacity-loss',
          ruling: 'required',
          followedBy: 'agent set ...',
        }),
    ),
    route('agent remove', 'orch', 'agent remove'),
    {
      ...route('agent share', 'orch', 'agent share'),
      description:
        'share one local agent declaration with a record space, or use --all to share every vendor-operated enabled and disabled row; self-operated rows are skipped because their endpoints belong to this machine',
      options: [
        { flags: '--all', description: 'share every local agent declaration' },
        { flags: '--space <slug>', description: 'select the destination record space' },
      ],
    },
    route('agent unshare', 'orch', 'agent unshare'),
    route('agent list', 'orch', 'agents'),
    route('agent typed-question backtest', 'orch', 'typed-question backtest'),
    route(
      'agent probe',
      'orch',
      'agent probe',
      'prove registration capabilities and clear a quota cooldown on success',
    ),
    ...[
      'context',
      'contract',
      'guide',
      'stats',
      'routing-backtest',
      'cost-backtest',
      'metric',
      'typed-question',
      'pick',
      'jobs',
    ].map((name) => route(`agent ${name}`, 'orch', name)),
    route('dashboard start', 'hub', 'serve', 'start the local dashboard'),
    route(
      'dashboard check',
      'hub',
      'serve-check',
      'confirm this checkout dashboard is not serving',
    ),
    route('dashboard stop', 'hub', 'serve-stop', 'stop this checkout dashboard'),
    route('dashboard login', 'hub', 'login', 'print a one-time local dashboard login URL'),
    {
      command: ['machine', 'doctor'],
      owner: 'composite',
      description: 'inspect orchestrator and hub health',
      composite: [
        {
          owner: 'orch',
          argv: ['doctor'],
          label: 'orchestrator doctor',
          options: { '--wake': false },
        },
        { owner: 'hub', argv: ['doctor'], label: 'hub health' },
      ],
      continueOnFailure: true,
    },
    {
      command: ['machine', 'migrate'],
      owner: 'composite',
      description: 'migrate the orchestrator and hub stores',
      composite: [
        {
          owner: 'orch',
          argv: ['migrate'],
          label: 'orchestrator migrate',
          options: {
            '--backfill-spec-sha': false,
          },
        },
        { owner: 'hub', argv: ['migrate'], label: 'hub migration' },
      ],
    },
    {
      command: ['machine', 'storage'],
      owner: 'storage',
      description: 'measure every table and its declared lifecycle',
      options: [{ flags: '--json', description: 'write the storage report as JSON' }],
    },
    route(
      'machine update',
      'orch',
      'update',
      'update the installed release, or update a checkout after draining runs',
    ),
    route('machine gate-facts', 'orch', 'gate-facts', 'write branch-stable gate facts'),
    route('machine reconcile', 'hub', 'reconcile'),
    route('machine sleep', 'orch', 'sleep', 'report whether this machine is idle enough to sleep'),
    route('machine wake', 'orch', 'wake', 'bring a sleeping machine back and wait for SSH'),
    ...[
      'health',
      'blockers',
      'monitor',
      'load',
      'provisioning',
      'efficiency',
      'sweep',
      'reclaim',
      'rename',
      'retire',
      'settings',
      'setup-ask',
      'reclassify-failures',
      'spare',
    ].map((name) => route(`machine ${name}`, 'orch', name)),
    route('machine config', 'orch', 'machine-config'),
    route('machine setup', 'orch', 'setup', 'set up this machine: level and projects'),
    route(
      'machine join',
      'orch',
      'machine-config machine join',
      'print a pairing code and wait for an approved machine to approve this one',
    ),
    route(
      'machine approve',
      'orch',
      'machine-config machine approve',
      'approve a joining machine with its pairing code',
    ),
    route(
      'machine anchor',
      'orch',
      'machine-config machine anchor',
      'anchor this record space machine trust log',
    ),
    route(
      'machine recover',
      'orch',
      'machine-config machine recover',
      'recover this machine into a record space machine trust log',
    ),
    route('machine reclaim-fixture-questions', 'hub', 'reclaim-fixture-questions'),
    { command: ['machine', 'journal'], owner: 'orch', argv: ['journal'], hidden: true },
    { command: ['machine', 'post-update'], owner: 'orch', argv: ['post-update'], hidden: true },
    { command: ['machine', 'store-path'], owner: 'orch', argv: ['store-path'], hidden: true },
    {
      command: ['machine', 'tunnels', 'serve-pac'],
      owner: 'orch',
      argv: ['tunnels', 'serve-pac'],
      hidden: true,
    },
    {
      command: ['machine', 'launch-agents', 'refresh'],
      owner: 'orch',
      argv: ['launch-agents', 'refresh'],
      hidden: true,
    },
    { command: ['machine', 'init-db'], owner: 'orch', argv: ['init-db'], hidden: true },
    {
      command: ['machine', 'legacy-calls'],
      owner: 'local',
      description: 'report legacy orchestrator and hub invocations',
      options: [
        {
          flags: '--since <timestamp>',
          description: 'include calls at or after this ISO timestamp',
        },
        { flags: '--json', description: 'print the report as JSON' },
      ],
    },
    route('mcp serve', 'orch', 'mcp'),
    route('mcp headers', 'orch', 'mcp-headers', 'print declared server headers as JSON'),
    route('mcp connect', 'orch', 'mcp-connect', 'serve a declared MCP server over stdio'),
    route('mcp relay', 'orch', 'mcp-relay', 'connect a confined worker to its host MCP server'),
    { command: ['mcp', 'serve-child'], owner: 'orch', argv: ['mcp-serve-child'], hidden: true },
    route('mcp ask-server', 'orch', 'ask-server'),
  ] satisfies CommandRoute[]
).sort((left, right) => right.command.length - left.command.length)

export function resolveRoute(
  argv: readonly string[],
): { route: CommandRoute; rest: string[] } | null {
  for (const candidate of ROUTES) {
    if (candidate.command.every((part, index) => argv[index] === part)) {
      return { route: candidate, rest: argv.slice(candidate.command.length) }
    }
  }
  return null
}
