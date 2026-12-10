import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { localModelTunnelDiagnosis } from './local-model-tunnel-remedy.ts'

test('the local-model tunnel diagnosis follows the running platform', () => {
  const linux = localModelTunnelDiagnosis('linux')
  expect(linux).toBe(
    '\nthe local model is out of routing until this clears. In order:\n' +
      '  1. is the box up?      ping <host-alias>\n' +
      `  2. is the tunnel up?   this Linux machine has no local-model-tunnel service yet (${PLATFORM_SLUG}#3359); check the ssh tunnel process with: pgrep -af ssh\n` +
      "  3. is the server up?   ssh <host-alias> 'docker ps'\n" +
      'Routing has already excluded it, so nothing is being sent at it meanwhile.',
  )
  for (const macosTerm of ['brew', 'launchctl', 'Library', 'ops/install.sh', 'launchd']) {
    expect(linux).not.toContain(macosTerm)
  }
  expect(localModelTunnelDiagnosis('darwin')).toBe(
    '\nthe local model is out of routing until this clears. In order:\n' +
      '  1. is the box up?      ping <host-alias>\n' +
      '  2. is the tunnel up?   launchctl list com.user.local-model-tunnel\n' +
      '     and its log:        ~/Library/Logs/local-model-tunnel/launchd.err.log\n' +
      "  3. is the server up?   ssh <host-alias> 'docker ps'\n" +
      'Routing has already excluded it, so nothing is being sent at it meanwhile.',
  )
})
