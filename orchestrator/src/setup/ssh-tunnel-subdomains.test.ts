import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { Project } from '../project/projects.ts'
import { declaredTunnelSubdomains } from './ssh-tunnel-subdomains.ts'

function project(name: string, path = `/projects/${name}`): Project {
  return {
    recordId: name,
    recordRevision: null,
    name,
    path,
    stack: null,
    canon: false,
    retiredAt: null,
    settings: { worktree: { recipePath: `${PLATFORM_SLUG}.jsonc` } },
  }
}

test('returns the sorted de-duplicated union from registered checkouts only', () => {
  const loaded: string[] = []
  expect(
    declaredTunnelSubdomains([project('alpha'), project('absent'), project('beta')], {
      checkoutExists: (path) => !path.endsWith('/absent'),
      fileExists: () => true,
      loadRecipe: (path) => {
        loaded.push(path)
        return {
          ok: true,
          recipe: { create: [], subdomains: path.endsWith('/alpha') ? ['web', 'api'] : ['api'] },
        }
      },
    }),
  ).toEqual({ subdomains: ['api', 'web'], warnings: [] })
  expect(loaded).toEqual(['/projects/alpha', '/projects/beta'])
})

test('turns one unreadable tracked recipe into one warning naming its project and file', () => {
  const result = declaredTunnelSubdomains([project('broken')], {
    checkoutExists: () => true,
    fileExists: () => true,
    loadRecipe: () => ({ ok: false, errors: ['permission denied', 'invalid JSONC'] }),
  })

  expect(result.subdomains).toEqual([])
  expect(result.warnings).toHaveLength(1)
  expect(result.warnings[0]).toContain('project broken')
  expect(result.warnings[0]).toContain(`/projects/broken/${PLATFORM_SLUG}.jsonc`)
})

test('inline and undeclared recipes contribute nothing and need no warning', () => {
  const inline = { ...project('inline'), settings: { worktree: { recipe: {} } } } as Project
  const none = { ...project('none'), settings: {} } as Project
  expect(
    declaredTunnelSubdomains([inline, none], {
      checkoutExists: () => true,
      fileExists: () => false,
    }),
  ).toEqual({ subdomains: [], warnings: [] })
})
