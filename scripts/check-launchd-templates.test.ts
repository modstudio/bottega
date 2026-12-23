import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PLATFORM_SLUG } from '../shared/brand.ts'
import { SYSTEMD_UNITS } from '../shared/schedule-policy.ts'
import {
  checkRenderedPlist,
  clockParts,
  installerPlaceholders,
  installerPlaceholderValues,
  installerRenderRules,
  launchdCoverageErrors,
  launchdFieldTypeViolations,
  launchdPreflight,
  missingInstallRules,
  servicePathOrderViolations,
  systemdTemplateMappingErrors,
  templatePlaceholders,
} from './check-launchd-templates.ts'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

describe('templatePlaceholders', () => {
  test('names each placeholder once, in the order it appears', () => {
    expect(
      templatePlaceholders('<integer>__B__</integer><key>__A__</key><integer>__B__</integer>'),
    ).toEqual(['__B__', '__A__'])
  })
})

describe('servicePathOrderViolations', () => {
  const unit = (path: string) => `[Service]\nEnvironment="PATH=${path}"\n`
  const plist = (path: string) => `<key>PATH</key>\n<string>${path}</string>`

  test('accepts the user bin first for systemd and after package managers for launchd', () => {
    expect(servicePathOrderViolations('a.service', unit('__HOME__/.local/bin:/usr/bin'))).toEqual(
      [],
    )
    expect(
      servicePathOrderViolations(
        'a.plist.template',
        plist('/opt/homebrew/bin:/usr/local/bin:__HOME__/.local/bin:/usr/bin'),
      ),
    ).toEqual([])
  })

  test('refuses a system directory ahead of the user bin, or no user bin', () => {
    for (const path of [
      '/usr/bin:__HOME__/.local/bin',
      '/usr/local/bin:__HOME__/.local/bin',
      '/usr/bin',
    ])
      expect(servicePathOrderViolations('a.service', unit(path))).toHaveLength(1)
    expect(
      servicePathOrderViolations('a.plist.template', plist('/usr/bin:__HOME__/.local/bin')),
    ).toHaveLength(1)
  })
})

describe('installerPlaceholders', () => {
  test('a script with no renderer invocation has no install rules', () => {
    expect(installerPlaceholders('sed -e "s#__HOME__#home#g" "$tmpl"')).toEqual(new Set())
  })

  test('an invocation of the shared renderer covers only the pairs it passes', () => {
    const rules = installerPlaceholders(
      `bun --no-env-file "$INSTALL_ROOT/shared/launch-agent-render.ts" "$tmpl" "$target" \\
        "__HOME__" "$HOME" "__INSTALL_ROOT__" "$INSTALL_ROOT"`,
    )
    expect(rules).toEqual(new Set(['__HOME__', '__INSTALL_ROOT__']))
  })
})

describe('missingInstallRules', () => {
  test('a template placeholder fails loudly when the installer does not invoke the renderer', () => {
    const errors = missingInstallRules({
      templateName: 'ops/launchd/com.user.example.plist.template',
      templateText: '<dict><key>Hour</key><integer>__NO_RULE__</integer></dict>',
      installerName: 'ops/install.sh',
      installRules: installerPlaceholders('sed -e "s#__INSTALL_ROOT__#root#g" "$tmpl"'),
    })
    expect(errors).toEqual([
      'ops/launchd/com.user.example.plist.template: placeholder __NO_RULE__ has no rule in ops/install.sh',
    ])
  })

  test('a placeholder passed to the renderer is covered', () => {
    expect(
      missingInstallRules({
        templateName: 'ops/launchd/com.user.example.plist.template',
        templateText: '<integer>__SPARE_START_HOUR__</integer>',
        installerName: 'ops/install.sh',
        installRules: installerPlaceholders(
          'bun --no-env-file shared/launch-agent-render.ts "$tmpl" "$target" "__SPARE_START_HOUR__" "$hour"',
        ),
      }),
    ).toEqual([])
  })
})

describe('the checked-in templates', () => {
  test('the checkout collector renders its current executable path', () => {
    const values = installerPlaceholderValues(
      readFileSync(join(repositoryRoot, 'hub/bin/install-launchd.sh'), 'utf8'),
    )
    expect(values.get('__BOTTEGA_BIN__')).toBe(`$INSTALL_ROOT/bin/${PLATFORM_SLUG}`)
  })

  test('every placeholder is rendered by the installer that owns the template', () => {
    const concerns = [
      { directory: 'ops/launchd', installer: 'ops/install.sh' },
      { directory: 'hub/launchd', installer: 'hub/bin/install-launchd.sh' },
    ]
    for (const { directory, installer } of concerns) {
      const installRules = installerRenderRules(
        readFileSync(join(repositoryRoot, installer), 'utf8'),
      )
      const names = readdirSync(join(repositoryRoot, directory)).filter((name) =>
        name.endsWith('.plist.template'),
      )
      expect(names.length).toBeGreaterThan(0)
      for (const name of names) {
        const templateText = readFileSync(join(repositoryRoot, directory, name), 'utf8')
        expect(
          missingInstallRules({
            templateName: `${directory}/${name}`,
            templateText,
            installerName: installer,
            installRules,
          }),
        ).toEqual([])
      }
    }
  })
})

describe('systemdTemplateMappingErrors', () => {
  const mappedNames = Object.values(SYSTEMD_UNITS).flat()

  test('accepts exactly the mapped units', () => {
    expect(systemdTemplateMappingErrors(mappedNames)).toEqual([])
  })

  test('reports unowned and missing unit files', () => {
    expect(systemdTemplateMappingErrors([...mappedNames.slice(1), 'stray.timer'])).toEqual([
      'ops/systemd/stray.timer: systemd unit is not in SYSTEMD_UNITS',
      'ops/systemd/orch-sweep.service: mapped systemd unit file is missing',
    ])
  })
})

describe('launchdCoverageErrors', () => {
  test('accepts labels with exactly one systemd mapping or launchd-only reason', () => {
    expect(
      launchdCoverageErrors(
        ['com.user.systemd', 'com.user.launchd'],
        new Set(['com.user.systemd']),
        { 'com.user.launchd': 'macOS tooling' },
      ),
    ).toEqual([])
  })

  test('refuses a label with no Linux disposition', () => {
    expect(launchdCoverageErrors(['com.user.missing'], new Set(), {})).toEqual([
      'com.user.missing: launchd template has no Linux disposition; add a SYSTEMD_UNITS entry or a LAUNCHD_ONLY_LABELS entry with a reason',
    ])
  })

  test('refuses a label mapped in both places', () => {
    expect(
      launchdCoverageErrors(['com.user.duplicate'], new Set(['com.user.duplicate']), {
        'com.user.duplicate': 'macOS tooling',
      }),
    ).toEqual([
      'com.user.duplicate: launchd template is in both SYSTEMD_UNITS and LAUNCHD_ONLY_LABELS; remove one entry',
    ])
  })

  test('refuses an empty reason and a declaration without a template', () => {
    expect(
      launchdCoverageErrors(['com.user.empty'], new Set(), {
        'com.user.empty': ' ',
        'com.user.stale': 'macOS tooling',
      }),
    ).toEqual([
      'com.user.empty: LAUNCHD_ONLY_LABELS reason must not be empty',
      'com.user.stale: LAUNCHD_ONLY_LABELS entry names no launchd template; remove the entry',
    ])
  })
})

test('launchd coverage failures are reported when plist validators are unavailable', () => {
  expect(
    launchdPreflight(['com.user.missing'], new Set(), {}, { plutil: null, plistutil: null }),
  ).toEqual({
    kind: 'coverage-errors',
    errors: [
      'com.user.missing: launchd template has no Linux disposition; add a SYSTEMD_UNITS entry or a LAUNCHD_ONLY_LABELS entry with a reason',
    ],
  })
})

test('launchd preflight selects an available plist validator', () => {
  expect(
    launchdPreflight([], new Set(), {}, { plutil: '/usr/bin/plutil', plistutil: null }),
  ).toEqual({ kind: 'ready', tool: { kind: 'plutil', path: '/usr/bin/plutil' } })
  expect(
    launchdPreflight([], new Set(), {}, { plutil: null, plistutil: '/usr/bin/plistutil' }),
  ).toEqual({ kind: 'ready', tool: { kind: 'plistutil', path: '/usr/bin/plistutil' } })
})

describe('plistutil validation', () => {
  const input = {
    name: 'ops/launchd/com.user.example.plist.template',
    path: '/tmp/example.plist',
    tool: { kind: 'plistutil', path: '/usr/bin/plistutil' } as const,
  }

  test('a malformed rendered template fails conversion without spawning', () => {
    const argv: string[][] = []
    expect(
      checkRenderedPlist(input, (command) => {
        argv.push([...command])
        return { exitCode: 1, stdout: '', stderr: 'ERROR: malformed plist' }
      }),
    ).toEqual([
      `${input.name}: launchd template failed plistutil JSON conversion`,
      'ERROR: malformed plist',
    ])
    expect(argv).toEqual([
      ['/usr/bin/plistutil', '-i', '/tmp/example.plist', '-f', 'json', '-o', '-'],
    ])
  })

  test('a rendered template with a wrong field type fails the shared JSON checks', () => {
    expect(
      checkRenderedPlist(input, () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          ProgramArguments: ['/bin/true'],
          QueueDirectories: { '/tmp/queue': true },
        }),
        stderr: '',
      })),
    ).toEqual([`${input.name}: QueueDirectories must be an array of strings`])
  })

  test('a nonexistent first program argument fails validation', () => {
    expect(
      checkRenderedPlist(input, () => ({
        exitCode: 0,
        stdout: JSON.stringify({ ProgramArguments: ['/nonexistent/program'] }),
        stderr: '',
      })),
    ).toEqual([`${input.name}: launchd program does not exist: /nonexistent/program`])
  })

  test('an absent first program argument fails validation', () => {
    expect(
      checkRenderedPlist(input, () => ({
        exitCode: 0,
        stdout: JSON.stringify({}),
        stderr: '',
      })),
    ).toEqual([`${input.name}: launchd template has no first program argument`])
  })
})

test('plutil keeps lint, conversion, and extraction in order', () => {
  const commands: string[][] = []
  expect(
    checkRenderedPlist(
      {
        name: 'ops/launchd/com.user.example.plist.template',
        path: '/tmp/example.plist',
        tool: { kind: 'plutil', path: '/usr/bin/plutil' },
      },
      (command) => {
        commands.push([...command])
        if (command.includes('-convert')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ QueueDirectories: { '/tmp/queue': true } }),
            stderr: '',
          }
        }
        if (command.includes('-extract')) {
          return { exitCode: 0, stdout: '/nonexistent/program\n', stderr: '' }
        }
        return {
          exitCode: 0,
          stdout: '',
          stderr: '',
        }
      },
    ),
  ).toEqual([
    'ops/launchd/com.user.example.plist.template: QueueDirectories must be an array of strings',
    'ops/launchd/com.user.example.plist.template: launchd program does not exist: /nonexistent/program',
  ])
  expect(commands).toEqual([
    ['/usr/bin/plutil', '-lint', '/tmp/example.plist'],
    ['/usr/bin/plutil', '-convert', 'json', '-o', '-', '/tmp/example.plist'],
    ['/usr/bin/plutil', '-extract', 'ProgramArguments.0', 'raw', '/tmp/example.plist'],
  ])
})

test('a plutil lint failure stops before conversion', () => {
  const commands: string[][] = []
  const input = {
    name: 'ops/launchd/com.user.example.plist.template',
    path: '/tmp/example.plist',
    tool: { kind: 'plutil', path: '/usr/bin/plutil' } as const,
  }
  expect(
    checkRenderedPlist(input, (command) => {
      commands.push([...command])
      return { exitCode: 1, stdout: '', stderr: 'invalid plist' }
    }),
  ).toEqual([`${input.name}: launchd template failed plutil -lint`, 'invalid plist'])
  expect(commands).toEqual([['/usr/bin/plutil', '-lint', '/tmp/example.plist']])
})

describe('clockParts', () => {
  test('reads an HH:MM value', () => {
    expect(clockParts('22:00')).toEqual({ hour: 22, minute: 0 })
    expect(clockParts('05:30')).toEqual({ hour: 5, minute: 30 })
  })

  test('rejects a malformed value', () => {
    expect(clockParts('22')).toBeNull()
    expect(clockParts('5pm')).toBeNull()
    expect(clockParts('24:00')).toBeNull()
    expect(clockParts('22:60')).toBeNull()
  })
})

test('a QueueDirectories dictionary is refused', () => {
  expect(
    launchdFieldTypeViolations(
      { QueueDirectories: { '/tmp/record-sync': true } },
      'record-sync.plist',
    ),
  ).toEqual(['record-sync.plist: QueueDirectories must be an array of strings'])
})
