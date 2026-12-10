import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_NAME, PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  FIX_DEFECT_BACKSTOP_SECONDS,
  MONITOR_BACKSTOP_SECONDS,
} from '../../../shared/launch-agent-render.ts'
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
import { spareStartRenderValues } from './setup-schedule-runtime.ts'
import {
  gatherInstalledRetiredLaunchdScheduleLabels,
  restartLongRunningLaunchdSchedules,
} from './setup-schedules.ts'
import { restartLongRunningSystemdSchedules } from './setup-systemd-schedules.ts'

const skipFacts = {
  platform: 'linux' as const,
  recordTunnelApp: '',
  flyctlOnPath: false,
  machineSleepProvider: '',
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
    installationRoot: '/opt',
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
      flyctlOnPath: true,
      machineSleepProvider: 'hetzner',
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
      installationRoot: `/Applications/${PLATFORM_NAME}`,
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
    const expectedProgram =
      label === 'com.user.orch-record-sync'
        ? '/bin/sh'
        : label === 'com.user.record-tunnel'
          ? flyctl
          : bottegaBin
    expect(program).toBe(expectedProgram)
    if (label === 'com.user.record-tunnel') {
      expect(rendered).toContain('record-app')
    }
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
    installationRoot: `/Applications/${PLATFORM_NAME}`,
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
    installationRoot: `/opt/${PLATFORM_SLUG}`,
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
