import { ConfigError, loadEnv } from '../../src/config/env'
import { createLogger, redact } from '../../src/shared/logger'

const base = {
  NODE_ENV: 'development',
  DATABASE_URL: 'postgres://u@localhost:5432/db',
  DATABASE_SSL: 'disable',
  BILLING_ISSUER: 'https://billing.local',
  ENTITLEMENT_SIGNING_KEY_PATH: '/k',
  ENTITLEMENT_KEY_ID: 'k1',
  OWNER_SESSION_SECRET: 'y'.repeat(40),
  IDENTITY_BROKER_ISSUER: 'https://broker.local',
  IDENTITY_BROKER_PUBLIC_KEY_PATH: '/b',
  IDENTITY_PORTAL_AUDIENCE: 'portal',
  ADMIN_API_TOKEN_SHA256: 'a'.repeat(64),
  PAYMENT_PROVIDERS: 'fake,manual',
  DEFAULT_PAYMENT_PROVIDER: 'fake',
  CHECKOUT_REDIRECT_URL: 'https://portal.local/return'
}
const wompi = { PAYMENT_PROVIDERS: 'wompi', DEFAULT_PAYMENT_PROVIDER: 'wompi', WOMPI_ENV: 'sandbox', WOMPI_API_BASE: 'https://sandbox.wompi.co/v1', WOMPI_PUBLIC_KEY: 'pub_test_a', WOMPI_PRIVATE_KEY: 'prv_test_a', WOMPI_INTEGRITY_SECRET: 'test_integrity_a', WOMPI_EVENTS_SECRET: 'test_events_a' }

describe('environment validation', () => {
  it('accepts an isolated development configuration', () => {
    expect(loadEnv(base).PAYMENT_PROVIDERS).toEqual(['fake', 'manual'])
    expect(loadEnv(base).LEGACY_RIDES_ENABLED).toBe(false)
  })

  it('reports missing variable names, never values', () => {
    try {
      loadEnv({ ...base, OWNER_SESSION_SECRET: 'short-secret-value' })
      throw new Error('should fail')
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError)
      expect((e as Error).message).toContain('OWNER_SESSION_SECRET')
      expect((e as Error).message).not.toContain('short-secret-value')
    }
  })

  it('wompi rejects a loopback redirect (its checkout answers 403)', () => {
    expect(loadEnv({ ...base, ...wompi }).WOMPI_ENV).toBe('sandbox')
    for (const host of ['localhost', '127.0.0.1', '[::1]']) {
      expect(() => loadEnv({ ...base, ...wompi, CHECKOUT_REDIRECT_URL: `http://${host}:4900/return` })).toThrow(/CHECKOUT_REDIRECT_URL/)
    }
  })

  it('production requires TLS verification, CORS origins and forbids the fake provider', () => {
    expect(() => loadEnv({ ...base, NODE_ENV: 'production' })).toThrow(/verify-full.*fake.*CORS/)
  })

  it('Wompi keys must match the declared environment', () => {
    expect(loadEnv({ ...base, ...wompi }).WOMPI_ENV).toBe('sandbox')
    expect(() => loadEnv({ ...base, ...wompi, WOMPI_PRIVATE_KEY: 'prv_prod_a' })).toThrow(/WOMPI_PRIVATE_KEY/)
    expect(() => loadEnv({ ...base, ...wompi, WOMPI_API_BASE: 'https://production.wompi.co/v1' })).toThrow(/WOMPI_API_BASE/)
    expect(() => loadEnv({ ...base, ...wompi, WOMPI_ENV: 'production', WOMPI_API_BASE: 'https://production.wompi.co/v1', WOMPI_PUBLIC_KEY: 'pub_prod_a', WOMPI_PRIVATE_KEY: 'prv_prod_a', WOMPI_INTEGRITY_SECRET: 'prod_integrity_a', WOMPI_EVENTS_SECRET: 'prod_events_a' }))
      .toThrow(/only allowed with NODE_ENV=production/)
  })
})

describe('logger redaction', () => {
  it('redacts sensitive keys recursively', () => {
    const out = redact({ authorization: 'Bearer x', nested: { email: 'a@b.c', amountCents: 10, private_key: 'p' }, list: [{ token: 't' }] }) as Record<string, any>
    expect(out.authorization).toBe('[redacted]')
    expect(out.nested.email).toBe('[redacted]')
    expect(out.nested.private_key).toBe('[redacted]')
    expect(out.nested.amountCents).toBe(10)
    expect(out.list[0].token).toBe('[redacted]')
  })

  it('writes JSON lines without the secret values', () => {
    const lines: string[] = []
    createLogger('info', l => lines.push(l)).info('x', { password: 'hunter2', storeId: 's1' })
    expect(lines[0]).not.toContain('hunter2')
    expect(lines[0]).toContain('s1')
  })
})
