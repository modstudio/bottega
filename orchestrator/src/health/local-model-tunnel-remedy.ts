// concern: local-model tunnel diagnosis
/** Renders platform-specific diagnosis when the configured local-model endpoint is unreachable. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'

/** Render the ordered local-model diagnosis for the running platform. */
export function localModelTunnelDiagnosis(platform: NodeJS.Platform): string {
  const tunnelDiagnosis =
    platform === 'linux'
      ? `  2. is the tunnel up?   this Linux machine has no local-model-tunnel service yet (${PLATFORM_SLUG}#3359); check the ssh tunnel process with: pgrep -af ssh\n`
      : '  2. is the tunnel up?   launchctl list com.user.local-model-tunnel\n' +
        '     and its log:        ~/Library/Logs/local-model-tunnel/launchd.err.log\n'
  return (
    '\nthe local model is out of routing until this clears. In order:\n' +
    '  1. is the box up?      ping <host-alias>\n' +
    tunnelDiagnosis +
    "  3. is the server up?   ssh <host-alias> 'docker ps'\n" +
    'Routing has already excluded it, so nothing is being sent at it meanwhile.'
  )
}
