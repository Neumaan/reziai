/** Emit one machine-readable record per Node test completion. */
export default async function* reportAssertions(events) {
  for await (const event of events) {
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue
    const { name, nesting, details } = event.data
    const error = details.error?.cause
    yield JSON.stringify({
      name, nesting, passed: event.type === 'test:pass',
      failureType: details.error?.failureType, code: error?.code,
      message: error?.message, actual: error?.actual, expected: error?.expected,
    }) + '\n'
  }
}
