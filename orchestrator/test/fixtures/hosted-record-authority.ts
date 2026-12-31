/** Declare hosted authority independently of the client stub used by a test. */
export function useHostedRecordFixture(): () => void {
  const prior = process.env.BOTTEGA_RECORD_API_URL
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  return () => {
    if (prior === undefined) delete process.env.BOTTEGA_RECORD_API_URL
    else process.env.BOTTEGA_RECORD_API_URL = prior
  }
}
