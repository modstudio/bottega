// concern: record-use
/** Discovers hosted-record addresses and writes record.api_url and hub.url into machine configuration through shared/machine-config.ts. Must not know CLI grammar or authentication. */
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { ConfigEnvironment } from '../../../shared/config-directory.ts'
import { readMachineValueWithSource, setMachineValue } from '../../../shared/machine-config.ts'
import {
  isHttpAddress,
  RECORD_CLIENT_ADDRESSES_PATH,
  type RecordClientAddresses,
} from '../../../shared/record-client-addresses.ts'

type RecordUseRequest = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

function discoveredAddresses(body: unknown): RecordClientAddresses {
  if (
    typeof body !== 'object' ||
    body === null ||
    !isHttpAddress(Reflect.get(body, 'recordApiUrl')) ||
    !isHttpAddress(Reflect.get(body, 'hubHostedUrl'))
  ) {
    throw new Error(
      'the discovery response did not contain valid recordApiUrl and hubHostedUrl addresses',
    )
  }
  return {
    recordApiUrl: Reflect.get(body, 'recordApiUrl'),
    hubHostedUrl: Reflect.get(body, 'hubHostedUrl'),
  }
}

export async function useHostedRecord(
  address: string,
  presentation: { log(message: string): void; warn(message: string): void },
  environment: ConfigEnvironment = process.env,
  request: RecordUseRequest = fetch,
): Promise<void> {
  const discoveryUrl = new URL(address)
  discoveryUrl.pathname = `${discoveryUrl.pathname.replace(/\/+$/, '')}${RECORD_CLIENT_ADDRESSES_PATH}`
  let response: Response
  try {
    response = await request(discoveryUrl)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`cannot use hosted record at ${address}: ${reason}`)
  }
  if (!response.ok) {
    throw new Error(
      `cannot use hosted record at ${address}: discovery returned ${response.status} ${response.statusText}`,
    )
  }
  let addresses: RecordClientAddresses
  try {
    addresses = discoveredAddresses(await response.json())
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`cannot use hosted record at ${address}: ${reason}`)
  }

  setMachineValue('record.api_url', addresses.recordApiUrl, environment)
  setMachineValue('hub.url', addresses.hubHostedUrl, environment)
  presentation.log(`wrote record.api_url=${addresses.recordApiUrl} to machine.toml`)
  presentation.log(`wrote hub.url=${addresses.hubHostedUrl} to machine.toml`)
  for (const [key, value] of [
    ['record.api_url', addresses.recordApiUrl],
    ['hub.url', addresses.hubHostedUrl],
  ] as const) {
    const resolved = readMachineValueWithSource(key, environment)
    if (resolved.source.kind === 'environment' && resolved.value !== value) {
      presentation.warn(`${resolved.source.name} from the environment wins for this shell`)
    }
  }
  presentation.log(`next: ${PLATFORM_SLUG} record sign-in --email <email>`)
}
