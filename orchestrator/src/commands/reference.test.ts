import { expect, test } from 'bun:test'
import { Command } from 'commander'
import { register } from './reference.ts'

test('reference publish resolves the checkout root from a subdirectory', async () => {
  const published: string[] = []
  const program = new Command()
  register(program, {
    cwd: () => '/checkout/orchestrator/src',
    toplevel: (cwd) => {
      expect(cwd).toBe('/checkout/orchestrator/src')
      return '/checkout'
    },
    publish: async (root) => {
      published.push(root)
      return []
    },
  })

  await program.parseAsync(['reference', 'publish'], { from: 'user' })

  expect(published).toEqual(['/checkout'])
})
