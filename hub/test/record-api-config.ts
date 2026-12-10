import { deleteMachineValue, setMachineValue } from '../../shared/machine-config.ts'

/** Configure the record address through the machine config prepared by the hub test preload. */
export function configureRecordApiUrl(address = 'https://configured-record.example.test') {
  if (process.env.BOTTEGA_RECORD_API_URL !== undefined) {
    throw new Error('hub test preload must leave BOTTEGA_RECORD_API_URL unset')
  }
  setMachineValue('record.api_url', address)
  return () => deleteMachineValue('record.api_url')
}
