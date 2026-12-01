import { withReleaseLock } from '../project/project-lock.ts'

const root = process.argv[2]
if (!root) throw new Error('release rung lock probe requires a repository path')

try {
  withReleaseLock(root, { session: 'probe', what: 'concurrent release probe' }, () => undefined)
  console.error('concurrent release unexpectedly acquired the release lock')
  process.exitCode = 1
} catch {
  console.log('concurrent release refused while rung ran')
}
