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
    loadRecipe: () => ({
      ok: false,
      errors: [`/projects/broken/${PLATFORM_SLUG}.jsonc: permission denied`, 'invalid JSONC'],
    }),
  })

  expect(result.subdomains).toEqual([])
  expect(result.warnings).toHaveLength(1)
  expect(result.warnings[0]).toContain('project broken')
  expect(result.warnings[0]).toContain(`/projects/broken/${PLATFORM_SLUG}.jsonc`)
})

test('loads the default tracked config when worktree settings are absent', () => {
  const defaultTracked = { ...project('default'), settings: {} } as Project
  const loaded: string[] = []
  expect(
    declaredTunnelSubdomains([defaultTracked], {
      checkoutExists: () => true,
      fileExists: (path) => path === `/projects/default/${PLATFORM_SLUG}.jsonc`,
      loadRecipe: (_projectPath, recipePath) => {
        loaded.push(recipePath)
        return { ok: true, recipe: { create: [], subdomains: ['web'] } }
      },
    }),
  ).toEqual({ subdomains: ['web'], warnings: [] })
  expect(loaded).toEqual([`${PLATFORM_SLUG}.jsonc`])
})

test('inline recipe wins over a declared recipe path without loading or warning', () => {
  const inline = {
    ...project('inline'),
    settings: { worktree: { recipe: {}, recipePath: `${PLATFORM_SLUG}.jsonc` } },
  } as Project
  let loadCalls = 0
  expect(
    declaredTunnelSubdomains([inline], {
      checkoutExists: () => true,
      fileExists: () => true,
      loadRecipe: () => {
        loadCalls += 1
        return { ok: false, errors: ['must not load'] }
      },
    }),
  ).toEqual({ subdomains: [], warnings: [] })
  expect(loadCalls).toBe(0)
})

test('undeclared recipes contribute nothing and need no warning', () => {
  const none = { ...project('none'), settings: {} } as Project
  expect(
    declaredTunnelSubdomains([none], {
      checkoutExists: () => true,
      fileExists: () => false,
    }),
  ).toEqual({ subdomains: [], warnings: [] })
})
