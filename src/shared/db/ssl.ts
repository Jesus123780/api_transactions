import { readFileSync } from 'node:fs'

/**
 * TLS options for pg. `verify-full` validates the certificate chain and host name
 * (optionally against a provider CA bundle, e.g. the RDS global bundle).
 * `disable` is only accepted outside production (see config/env.ts).
 */
export const buildSslOptions = (mode: string | undefined, caPath: string | undefined): false | { rejectUnauthorized: true, ca?: string } => {
  if (mode === 'disable') return false
  const ca = caPath !== undefined && caPath !== '' ? readFileSync(caPath, 'utf8') : undefined
  return ca !== undefined ? { rejectUnauthorized: true, ca } : { rejectUnauthorized: true }
}
