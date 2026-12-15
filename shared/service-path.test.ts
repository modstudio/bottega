import { expect, test } from 'bun:test'
import { readdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { PLATFORM_NAME, PLATFORM_SLUG } from './brand.ts'
import { launchdServicePath, systemdServicePath } from './service-path.ts'

const launchesPlatform = new RegExp(
  `(?:bin/${PLATFORM_SLUG}|${PLATFORM_SLUG}\\.ts|__${PLATFORM_SLUG.toUpperCase()}_BIN__)`,
)
const repositoryRoot = resolve(import.meta.dir, '..')

async function bottegaServiceDefinitions(directory: string, suffix: string) {
  const entries = await readdir(directory)
  return Promise.all(
    entries
      .filter((entry) => entry.endsWith(suffix))
      .map(async (entry) => ({
        entry,
        body: await readFile(join(directory, entry), 'utf8'),
      })),
  ).then((definitions) => definitions.filter(({ body }) => launchesPlatform.test(body)))
}

test(`every ${PLATFORM_NAME} service template carries the shared service PATH`, async () => {
  const launchd = await bottegaServiceDefinitions(
    join(repositoryRoot, 'ops', 'launchd'),
    '.plist.template',
  )
  const systemd = await bottegaServiceDefinitions(
    join(repositoryRoot, 'ops', 'systemd'),
    '.service',
  )

  expect(launchd.length).toBeGreaterThan(0)
  expect(systemd.length).toBeGreaterThan(0)
  for (const { entry, body } of launchd) {
    expect(body, entry).toMatch(
      new RegExp(
        `<key>PATH</key>\\s*<string>${launchdServicePath('__HOME__').replaceAll('/', '\\/')}</string>`,
      ),
    )
  }
  for (const { entry, body } of systemd) {
    expect(body, entry).toContain(`Environment="PATH=${systemdServicePath('__HOME__')}"`)
  }
})
