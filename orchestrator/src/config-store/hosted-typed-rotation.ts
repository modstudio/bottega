// concern: config-store-hosted-typed-rotation
import { hostedApiFetch } from '../../../shared/bounded-fetch.ts'
import type { ConfigClient } from '../../../shared/config-client.ts'
import type { ConfigEnvironment } from '../../../shared/config-directory.ts'
import { createHostedConfigValueOpener } from '../../../shared/config-store-read.ts'
import type { HostedConfigIdentity } from '../../../shared/hosted-config-space.ts'
import { resolveRecordApiUrl } from '../../../shared/record-api-url.ts'
import { RECORD_SIGN_IN_REMEDY } from '../../../shared/record-remedies.ts'
import { readRecordSessionToken } from '../../../shared/record-session.ts'
import { createConfigValueRecordClient } from './record-client.ts'
import { typedRotation } from './typed-rotation.ts'

export function hostedTypedRotation(
  client: ConfigClient,
  env: ConfigEnvironment,
  selectedIdentity?: HostedConfigIdentity,
) {
  const token = readRecordSessionToken()
  if (!token) throw new Error(RECORD_SIGN_IN_REMEDY)
  return typedRotation(
    createConfigValueRecordClient({
      baseUrl: resolveRecordApiUrl(env),
      token,
      transport: hostedApiFetch,
    }),
    createHostedConfigValueOpener(client, env, selectedIdentity),
  )
}
