/**
 * Guard: automated tests must never reach real services. Any global fetch not replaced by a test
 * double fails immediately. (Database traffic goes to the disposable loopback cluster only.)
 */
globalThis.fetch = (async (input: unknown) => {
  throw new Error(`network access is disabled in tests: ${String(input)}`)
}) as typeof fetch
