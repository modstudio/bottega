import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_NAME, PLATFORM_SLUG } from '../../../shared/brand.ts'
import { RUNTIME_ASSETS, registerEmbeddedAssets } from '../../../shared/embedded-assets.ts'
import {
  FIX_DEFECT_BACKSTOP_SECONDS,
  MONITOR_BACKSTOP_SECONDS,
} from '../../../shared/launch-agent-render.ts'
import { setMachineValue } from '../../../shared/machine-config.ts'
import {
  LAUNCHD_TEMPLATE_PATHS,
  MAINTENANCE_SCHEDULE_LABELS,
  RESTART_ON_UPDATE_MAINTENANCE_LABELS,
  SYSTEMD_UNITS,
} from '../../../shared/schedule-policy.ts'
import {
  RECORD_SYNC_PENDING_MARKER,
  recordSyncQueueDirectory,
  STATE_HOME_ENV,
} from '../../../shared/state-directory.ts'
import {
  maintenanceSchedulePlan,
  renderMaintenanceSchedule,
  requiredMaintenanceLabels,
} from './setup-schedule-policy.ts'
import { decideScheduleRemoval, decideSkippedScheduleRemoval } from './setup-schedule-removal.ts'
import {
  scheduleConcernDirectory,
  scheduleValues,
  spareStartRenderValues,
} from './setup-schedule-runtime.ts'
import {
  gatherInstalledRetiredLaunchdScheduleLabels,
  restartLongRunningLaunchdSchedules,
} from './setup-schedules.ts'
import { restartLongRunningSystemdSchedules } from './setup-systemd-schedules.ts'

const skipFacts = {
  platform: 'linux' as const,
  recordTunnelApp: '',
  flyCliOnPath: false,
  machineSleepProvider: '',
  hostedUrl: 'https://hub.example',
  managedCanonCheckouts: { registered: 1, unavailable: 0 },
  platformProjectRegistered: true,
}

test('schedule runtime gathers the hosted URL from machine config', () => {
  const root = mkdtempSync(join(tmpdir(), 'setup-schedule-machine-config-'))
  const environment = {
    BOTTEGA_CONFIG_HOME: join(root, 'config'),
    HOME: join(root, 'home'),
  }
  try {
    setMachineValue('hub.url', 'https://hub.example.test', environment)
    expect(scheduleValues(environment).hostedUrl).toBe('https://hub.example.test')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

function expectedLaunchdProgram(label: string, bottegaBin: string, flyctl: string): string {
  if (label === 'com.user.orch-record-sync') return '/bin/sh'
  if (label === 'com.user.record-tunnel') return flyctl
  if (label === 'com.user.docker-prune')
    return `/Applications/${PLATFORM_NAME}/ops/bin/docker-prune.sh`
  if (label === 'com.user.orch-canon-audit')
    return `/Applications/${PLATFORM_NAME}/ops/bin/orch-canon-audit.sh`
  if (label === 'com.user.orch-canon-mirror')
    return `/Applications/${PLATFORM_NAME}/ops/bin/orch-canon-mirror.sh`
  if (label === 'com.user.hub-note-maintenance')
    return `/Applications/${PLATFORM_NAME}/ops/bin/hub-note-maintenance.sh`
  if (label === 'com.user.orch-canon-eval')
    return `/Applications/${PLATFORM_NAME}/bin/${PLATFORM_SLUG}`
  return bottegaBin
}

test('skipped schedule removal disables enabled or active units before removing definitions', () => {
  expect(
    decideScheduleRemoval({
      retired: false,
      activationUnits: [
        { name: 'enabled.timer', enabled: true, active: false },
        { name: 'active.path', enabled: false, active: true },
        { name: 'absent.timer', enabled: false, active: false },
      ],
      installedUnits: ['enabled.timer', 'enabled.service'],
    }),
  ).toEqual({
    disableUnits: ['enabled.timer', 'active.path'],
    removeUnits: ['enabled.timer', 'enabled.service'],
    daemonReload: true,
  })
})

test('skipped schedule removal owes no reload when no definitions are installed', () => {
  expect(
    decideScheduleRemoval({
      retired: false,
      activationUnits: [{ name: 'stale.timer', enabled: true, active: false }],
      installedUnits: [],
    }),
  ).toEqual({ disableUnits: ['stale.timer'], removeUnits: [], daemonReload: false })
})

test('systemd preserves installed units for skipped schedules other than machine sleep', () => {
  expect(
    decideSkippedScheduleRemoval('record.tunnel_app is unset', {
      retired: false,
      activationUnits: [{ name: 'record-tunnel.service', enabled: true, active: true }],
      installedUnits: ['record-tunnel.service'],
    }),
  ).toEqual({ disableUnits: [], removeUnits: [], daemonReload: false })
})

test('launchd removes an installed plist for a retired schedule', () => {
  expect(
    decideSkippedScheduleRemoval('not installed by this release', {
      retired: true,
      activationUnits: [{ name: 'com.user.local-model-tunnel', enabled: false, active: true }],
      installedUnits: ['/Library/LaunchAgents/com.user.local-model-tunnel.plist'],
    }),
  ).toEqual({
    disableUnits: ['com.user.local-model-tunnel'],
    removeUnits: ['/Library/LaunchAgents/com.user.local-model-tunnel.plist'],
    daemonReload: true,
  })
})

test('launchd setup finds only installed retired schedule plists', () => {
  const root = mkdtempSync(join(tmpdir(), 'setup-retired-launchd-'))
  try {
    const installedHome = join(root, 'installed')
    const currentHome = join(root, 'current')
    const agents = join(installedHome, 'Library', 'LaunchAgents')
    mkdirSync(agents, { recursive: true })
    mkdirSync(currentHome)
    writeFileSync(join(agents, 'com.user.local-model-tunnel.plist'), '')

    expect(gatherInstalledRetiredLaunchdScheduleLabels(installedHome)).toEqual([
      'com.user.local-model-tunnel',
    ])
    expect(gatherInstalledRetiredLaunchdScheduleLabels(currentHome)).toEqual([])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('schedule install plan uses the canonical labels and shared skip decision', () => {
  expect(maintenanceSchedulePlan(skipFacts)).toEqual(
    MAINTENANCE_SCHEDULE_LABELS.map((label) => ({
      label,
      skipReason:
        label === 'com.user.record-tunnel'
          ? 'record.tunnel_app is unset'
          : label === 'com.user.machine-sleep'
            ? 'machine.sleep.provider is unset'
            : null,
    })),
  )
})

test('required schedules are the unskipped canonical labels only at full level', () => {
  expect(requiredMaintenanceLabels(skipFacts, 'full')).toEqual(
    MAINTENANCE_SCHEDULE_LABELS.filter(
      (label) => label !== 'com.user.record-tunnel' && label !== 'com.user.machine-sleep',
    ),
  )
  expect(requiredMaintenanceLabels(skipFacts, 'record')).toEqual([])
})

test('malformed spare start time skips only the spare schedule with the clearing command', () => {
  const values = {
    bottegaBin: `/opt/${PLATFORM_SLUG}`,
    platformSlug: PLATFORM_SLUG,
    installationRoot: '/opt',
    concernDirectory: '/opt/ops',
    home: '/home/operator',
    stateHomeEnvironment: STATE_HOME_ENV,
    stateHome: `/home/operator/.local/state/${PLATFORM_SLUG}`,
    hostedUrl: '',
    ...spareStartRenderValues('5pm'),
    flyctl: '',
    recordTunnelApp: '',
    recordTunnelLocalPort: 15432,
    recordTunnelRemotePort: 5432,
  }
  const plan = maintenanceSchedulePlan(
    {
      platform: 'linux',
      recordTunnelApp: 'record-app',
      flyCliOnPath: true,
      machineSleepProvider: 'hetzner',
      hostedUrl: 'https://hub.example',
      managedCanonCheckouts: { registered: 1, unavailable: 0 },
      platformProjectRegistered: true,
    },
    values,
  )
  expect(plan.find(({ label }) => label === 'com.user.orch-spare')?.skipReason).toBe(
    `spare.start_time is not HH:MM — run ${PLATFORM_SLUG} machine config set spare.start_time HH:MM`,
  )
  expect(plan.filter(({ skipReason }) => skipReason).map(({ label }) => label)).toEqual([
    'com.user.orch-spare',
  ])
})

test('spare start time renders valid hours and minutes', () => {
  expect(spareStartRenderValues('22:05')).toEqual({
    spareStartHour: 22,
    spareStartMinute: 5,
    spareSkipReason: null,
  })
  expect(spareStartRenderValues('00:00')).toEqual({
    spareStartHour: 0,
    spareStartMinute: 0,
    spareSkipReason: null,
  })
  expect(spareStartRenderValues('9:07')).toEqual({
    spareStartHour: 9,
    spareStartMinute: 7,
    spareSkipReason: null,
  })
})

test('machine sleep schedule follows the provider opt-in and is removed from the desired set when unset', () => {
  expect(
    requiredMaintenanceLabels({ ...skipFacts, machineSleepProvider: 'hetzner' }, 'full'),
  ).toContain('com.user.machine-sleep')
})

test('distribution schedule rendering replaces every placeholder for every label', () => {
  const bottegaBin = `/Applications/${PLATFORM_NAME}/${PLATFORM_SLUG}`
  const flyctl = '/opt/homebrew/bin/flyctl'
  for (const label of MAINTENANCE_SCHEDULE_LABELS) {
    const template = readFileSync(
      join(import.meta.dir, '..', '..', '..', LAUNCHD_TEMPLATE_PATHS[label]),
      'utf8',
    )
    const rendered = renderMaintenanceSchedule(template, {
      bottegaBin,
      platformSlug: PLATFORM_SLUG,
      installationRoot: `/Applications/${PLATFORM_NAME}`,
      concernDirectory: `/Applications/${PLATFORM_NAME}/ops`,
      home: '/Users/operator',
      stateHomeEnvironment: 'BOTTEGA_STATE_HOME',
      stateHome: `/Users/operator/.local/state/${PLATFORM_SLUG}`,
      hostedUrl: 'https://hub.example',
      spareStartHour: 22,
      spareStartMinute: 5,
      flyctl,
      recordTunnelApp: 'record-app',
      recordTunnelLocalPort: 15432,
      recordTunnelRemotePort: 5432,
    })
    const program = rendered.match(
      /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]+)<\/string>/,
    )?.[1]
    expect(program).toBe(expectedLaunchdProgram(label, bottegaBin, flyctl))
    if (label === 'com.user.record-tunnel') {
      expect(rendered).toContain('record-app')
    }
  }
})

test('hub-owned maintenance templates cannot consume the setup ops concern', () => {
  const repositoryRoot = join(import.meta.dir, '..', '..', '..')
  for (const templatePath of Object.values(LAUNCHD_TEMPLATE_PATHS)) {
    if (!templatePath.startsWith('hub/')) continue
    expect(readFileSync(join(repositoryRoot, templatePath), 'utf8')).not.toContain('__CONCERN__')
  }
})

test('distribution docker prune rendering uses the shipped ops runtime assets', () => {
  const repositoryRoot = join(import.meta.dir, '..', '..', '..')
  const stateRoot = mkdtempSync(join(tmpdir(), 'docker-prune-runtime-'))
  const declared = new Map(RUNTIME_ASSETS.map((asset) => [asset.packagePath, asset]))
  expect(declared.get('ops/bin/docker-prune.sh')?.mode).toBe(0o755)
  expect(declared.get('ops/bin/lib-logrotate.sh')?.mode).toBe(0o644)
  expect(statSync(join(repositoryRoot, 'ops/bin/docker-prune.sh')).isFile()).toBe(true)
  expect(statSync(join(repositoryRoot, 'ops/bin/lib-logrotate.sh')).isFile()).toBe(true)

  try {
    registerEmbeddedAssets({
      assets: Object.fromEntries(
        RUNTIME_ASSETS.map((asset) => [
          asset.packagePath,
          readFileSync(join(repositoryRoot, asset.packagePath), 'utf8'),
        ]),
      ),
      files: {},
      manifest: {
        name: PLATFORM_NAME,
        version: '1.2.3',
        built: '2026-12-10T00:00:00.000Z',
        commit: 'abcdef1234567890',
      },
    })
    const concernDirectory = scheduleConcernDirectory({ BOTTEGA_STATE_HOME: stateRoot })
    const template = readFileSync(
      join(repositoryRoot, 'ops/launchd/com.user.docker-prune.plist.template'),
      'utf8',
    )
    const rendered = renderMaintenanceSchedule(template, {
      bottegaBin: `/opt/${PLATFORM_SLUG}/bin/${PLATFORM_SLUG}`,
      platformSlug: PLATFORM_SLUG,
      installationRoot: `/opt/${PLATFORM_SLUG}`,
      concernDirectory,
      home: '/home/operator',
      stateHomeEnvironment: STATE_HOME_ENV,
      stateHome: stateRoot,
      hostedUrl: 'https://hub.example',
      spareStartHour: 22,
      spareStartMinute: 5,
      flyctl: '/home/operator/.local/bin/flyctl',
      recordTunnelApp: 'record-app',
      recordTunnelLocalPort: 15432,
      recordTunnelRemotePort: 5432,
    })
    expect(rendered).toContain(`<string>${concernDirectory}/bin/docker-prune.sh</string>`)
    expect(statSync(join(concernDirectory, 'bin/docker-prune.sh')).mode & 0o777).toBe(0o755)
    expect(statSync(join(concernDirectory, 'bin/lib-logrotate.sh')).mode & 0o777).toBe(0o644)
  } finally {
    registerEmbeddedAssets(null)
    rmSync(stateRoot, { recursive: true, force: true })
  }
})

test('record sync schedule drains the queue before record push', () => {
  const template = readFileSync(
    join(
      import.meta.dir,
      '..',
      '..',
      '..',
      'ops',
      'launchd',
      'com.user.orch-record-sync.plist.template',
    ),
    'utf8',
  )
  const rendered = renderMaintenanceSchedule(template, {
    bottegaBin: `/Applications/${PLATFORM_NAME}/${PLATFORM_SLUG}`,
    platformSlug: PLATFORM_SLUG,
    installationRoot: `/Applications/${PLATFORM_NAME}`,
    concernDirectory: `/Applications/${PLATFORM_NAME}/ops`,
    home: '/Users/operator',
    stateHomeEnvironment: 'BOTTEGA_STATE_HOME',
    stateHome: `/Users/operator/.local/state/${PLATFORM_SLUG}`,
    hostedUrl: 'https://hub.example',
    spareStartHour: 22,
    spareStartMinute: 5,
    flyctl: '/opt/homebrew/bin/flyctl',
    recordTunnelApp: 'record-app',
    recordTunnelLocalPort: 15432,
    recordTunnelRemotePort: 5432,
  })
  const remove = rendered.indexOf('rm -f &quot;')
  const push = rendered.indexOf('record push')
  expect(remove).toBeGreaterThan(-1)
  expect(push).toBeGreaterThan(remove)
  const env = { [STATE_HOME_ENV]: `/Users/operator/.local/state/${PLATFORM_SLUG}` }
  const queue = recordSyncQueueDirectory(env)
  expect(rendered.match(/rm -f &quot;([^&]+)&quot;/)?.[1]).toBe(
    join(queue, RECORD_SYNC_PENDING_MARKER),
  )
  expect(
    rendered.match(/<key>QueueDirectories<\/key>\s*<array>\s*<string>([^<]+)<\/string>/)?.[1],
  ).toBe(queue)
})

test('systemd schedule units render every placeholder and preserve intervals and queue', () => {
  const directory = join(import.meta.dir, '..', '..', '..', 'ops', 'systemd')
  const values = {
    bottegaBin: `/opt/${PLATFORM_SLUG}/bin/${PLATFORM_SLUG}`,
    platformSlug: PLATFORM_SLUG,
    installationRoot: `/opt/${PLATFORM_SLUG}`,
    concernDirectory: `/opt/${PLATFORM_SLUG}/ops`,
    home: '/home/operator',
    stateHomeEnvironment: STATE_HOME_ENV,
    stateHome: `/home/operator/.local/state/${PLATFORM_SLUG}`,
    hostedUrl: 'https://hub.example',
    spareStartHour: 22,
    spareStartMinute: 5,
    flyctl: '/home/operator/.local/bin/flyctl',
    recordTunnelApp: 'record-app',
    recordTunnelLocalPort: 15432,
    recordTunnelRemotePort: 5432,
  }
  const queue = recordSyncQueueDirectory({ [STATE_HOME_ENV]: values.stateHome })
  const servicePolicy = [
    'Nice=10',
    'IOSchedulingClass=idle',
    `Environment="PATH=/usr/bin:/bin:/usr/sbin:/sbin:${values.home}/.local/bin"`,
    `Environment="HOME=${values.home}"`,
    `Environment="${STATE_HOME_ENV}=${values.stateHome}"`,
    'WorkingDirectory=%h',
  ]
  const expectations = new Map<string, string[]>([
    [
      'orch-sweep.service',
      [`ExecStart="${values.bottegaBin}" machine sweep`, 'Nice=10', 'IOSchedulingClass=idle'],
    ],
    ['orch-sweep.timer', ['OnStartupSec=120', 'OnUnitActiveSec=7200']],
    [
      'orch-monitor.service',
      [
        `ExecStart="${values.bottegaBin}" machine monitor --backstop`,
        ...servicePolicy,
        `Environment="BOTTEGA_HOSTED_URL=${values.hostedUrl}"`,
      ],
    ],
    [
      'orch-monitor.timer',
      [
        'OnStartupSec=60',
        `OnUnitActiveSec=${MONITOR_BACKSTOP_SECONDS}`,
        'Unit=orch-monitor.service',
      ],
    ],
    [
      'orch-load-sample.service',
      [`ExecStart="${values.bottegaBin}" machine load sample`, ...servicePolicy],
    ],
    [
      'orch-load-sample.timer',
      ['OnStartupSec=60', 'OnUnitActiveSec=60', 'Unit=orch-load-sample.service'],
    ],
    [
      'orch-fix-defect.service',
      [
        `ExecStart="${values.bottegaBin}" workflow fix-defect`,
        ...servicePolicy,
        `Environment="BOTTEGA_HOSTED_URL=${values.hostedUrl}"`,
      ],
    ],
    [
      'orch-fix-defect.timer',
      [
        'OnStartupSec=120',
        `OnUnitActiveSec=${FIX_DEFECT_BACKSTOP_SECONDS}`,
        'Unit=orch-fix-defect.service',
      ],
    ],
    [
      'orch-spare.service',
      [`ExecStart="${values.bottegaBin}" machine spare run --job docs-drift`, ...servicePolicy],
    ],
    [
      'orch-spare.timer',
      [
        `OnCalendar=*-*-* ${values.spareStartHour}:${values.spareStartMinute}:00`,
        'Persistent=true',
        'Unit=orch-spare.service',
      ],
    ],
    [
      'orch-docker-prune.service',
      [
        `ExecStart="${values.concernDirectory}/bin/docker-prune.sh"`,
        `Environment="PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:/snap/bin:${values.home}/.local/bin"`,
        `Environment="DOCKER_PRUNE_LOG_DIRECTORY=${values.stateHome}/logs/docker-prune"`,
        ...servicePolicy.filter((fragment) => !fragment.startsWith('Environment="PATH=')),
      ],
    ],
    [
      'orch-docker-prune.timer',
      ['OnCalendar=*-*-* 05:30:00', 'Persistent=true', 'Unit=orch-docker-prune.service'],
    ],
    [
      'orch-canon-eval.service',
      [
        `ExecStart="${values.bottegaBin}" doc canon eval --project ${values.platformSlug}`,
        ...servicePolicy,
      ],
    ],
    [
      'orch-canon-eval.timer',
      ['OnCalendar=*-*-* 07:00:00', 'Persistent=true', 'Unit=orch-canon-eval.service'],
    ],
    [
      'orch-canon-audit.service',
      [`ExecStart="${values.bottegaBin}" doc canon audit`, ...servicePolicy],
    ],
    [
      'orch-canon-audit.timer',
      ['OnCalendar=*-*-* 08:00:00', 'Persistent=true', 'Unit=orch-canon-audit.service'],
    ],
    [
      'orch-canon-mirror.service',
      [`ExecStart="${values.bottegaBin}" doc canon mirror`, ...servicePolicy],
    ],
    [
      'orch-canon-mirror.timer',
      ['OnCalendar=*-*-* 08:30:00', 'Persistent=true', 'Unit=orch-canon-mirror.service'],
    ],
    [
      'hub-note-maintenance.service',
      [
        `ExecStart=/bin/sh -c '"${values.bottegaBin}" note stale; stale_status=$$?; "${values.bottegaBin}" note curate --scheduled; curator_status=$$?; if [ "$$stale_status" -ne 0 ] || [ "$$curator_status" -ne 0 ]; then exit 1; fi'`,
        ...servicePolicy,
        `Environment="BOTTEGA_HOSTED_URL=${values.hostedUrl}"`,
      ],
    ],
    [
      'hub-note-maintenance.timer',
      ['OnCalendar=*-*-* 07:30:00', 'Persistent=true', 'Unit=hub-note-maintenance.service'],
    ],
    ['machine-sleep.service', ['machine sleep --if-idle']],
    ['machine-sleep.timer', ['OnStartupSec=300', 'OnUnitActiveSec=300']],
    ['orch-record-sync.service', ['record push', 'record publish']],
    ['orch-record-sync.timer', ['OnStartupSec=60', 'OnUnitActiveSec=300']],
    ['orch-record-sync.path', [`DirectoryNotEmpty=${queue}`]],
    [
      'orch-board-watch.service',
      [
        `ExecStart="${values.bottegaBin}" board watch`,
        'Restart=always',
        'RestartSec=30',
        `Environment="${STATE_HOME_ENV}=${values.stateHome}"`,
        'WantedBy=default.target',
      ],
    ],
    [
      'hub-collect.service',
      [
        `ExecStart="${values.bottegaBin}" record pull --watch`,
        'Restart=always',
        'WantedBy=default.target',
      ],
    ],
    [
      'record-tunnel.service',
      [
        `ExecStart="${values.flyctl}" proxy 15432:5432 -a record-app`,
        `Environment="HOME=${values.home}"`,
        'RestartSec=30',
      ],
    ],
  ])

  expect(SYSTEMD_UNITS['com.user.orch-sweep']).toEqual(['orch-sweep.service', 'orch-sweep.timer'])
  expect(SYSTEMD_UNITS['com.user.orch-record-sync']).toEqual([
    'orch-record-sync.service',
    'orch-record-sync.timer',
    'orch-record-sync.path',
  ])
  for (const units of Object.values(SYSTEMD_UNITS)) {
    for (const name of units) {
      const rendered = renderMaintenanceSchedule(
        readFileSync(join(directory, name), 'utf8'),
        values,
      )
      expect(rendered.match(/__[A-Z0-9_]+__/g)).toBeNull()
      for (const fragment of expectations.get(name) ?? []) expect(rendered).toContain(fragment)
    }
  }
})

test('distribution restart adapters issue the ruled command for every long-running label', () => {
  const systemdCommands: string[][] = []
  const systemdResults = restartLongRunningSystemdSchedules({
    systemctl: '/usr/bin/systemctl',
    active: () => true,
    run: (systemctl, args) => systemdCommands.push([systemctl, '--user', ...args]),
  })
  expect(systemdCommands).toEqual(
    RESTART_ON_UPDATE_MAINTENANCE_LABELS.flatMap((label) =>
      SYSTEMD_UNITS[label]
        .filter((unit) => unit.endsWith('.service'))
        .map((unit) => ['/usr/bin/systemctl', '--user', 'try-restart', unit]),
    ),
  )
  expect(systemdResults.map(({ label, status }) => ({ label, status }))).toEqual(
    RESTART_ON_UPDATE_MAINTENANCE_LABELS.map((label) => ({ label, status: 'restarted' })),
  )

  const launchdCommands: string[][] = []
  const results = restartLongRunningLaunchdSchedules({
    launchctl: '/bin/launchctl',
    uid: 501,
    loaded: () => true,
    run: (argv) => launchdCommands.push(argv),
  })
  expect(launchdCommands).toEqual(
    RESTART_ON_UPDATE_MAINTENANCE_LABELS.map((label) => [
      '/bin/launchctl',
      'kill',
      'SIGTERM',
      `gui/501/${label}`,
    ]),
  )
  expect(results.map(({ label, status }) => ({ label, status }))).toEqual(
    RESTART_ON_UPDATE_MAINTENANCE_LABELS.map((label) => ({ label, status: 'restarted' })),
  )
})

test('systemd restart skips inactive or absent long-running units', () => {
  const commands: string[][] = []
  const results = restartLongRunningSystemdSchedules({
    systemctl: '/usr/bin/systemctl',
    active: () => false,
    run: (systemctl, args) => commands.push([systemctl, ...args]),
  })

  expect(commands).toEqual([])
  expect(results.map(({ label, status }) => ({ label, status }))).toEqual(
    RESTART_ON_UPDATE_MAINTENANCE_LABELS.map((label) => ({ label, status: 'inactive' })),
  )
})

test('launchd restart skips inactive labels and reports an unreachable gui domain', () => {
  for (const [loaded, status] of [
    [false, 'inactive'],
    [null, 'unreachable'],
  ] as const) {
    let commands = 0
    const results = restartLongRunningLaunchdSchedules({
      launchctl: 'launchctl',
      uid: 501,
      loaded: () => loaded,
      run: () => {
        commands += 1
      },
    })
    expect(commands).toBe(0)
    expect(results.map((result) => result.status)).toEqual(
      RESTART_ON_UPDATE_MAINTENANCE_LABELS.map(() => status),
    )
  }
})
