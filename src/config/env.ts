import { z } from 'zod'

/**
 * Environment validation. The process refuses to start with an invalid or unsafe configuration.
 * Secrets are never logged: validation errors only report variable names.
 */
const bool = (fallback: boolean): z.ZodType<boolean> =>
  z.enum(['true', 'false']).optional().transform(v => v === undefined ? fallback : v === 'true') as unknown as z.ZodType<boolean>

const list = z.string().optional().transform(v => (v ?? '').split(',').map(s => s.trim()).filter(s => s.length > 0))

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  TRUST_PROXY: bool(false),
  CORS_ALLOWED_ORIGINS: list,

  DATABASE_URL: z.string().url(),
  DATABASE_SSL: z.enum(['disable', 'verify-full']).default('verify-full'),
  DATABASE_CA_CERT_PATH: z.string().optional(),
  DATABASE_POOL_MAX: z.coerce.number().int().positive().default(10),

  BILLING_ISSUER: z.string().url(),
  ENTITLEMENT_SIGNING_KEY_PATH: z.string().min(1),
  ENTITLEMENT_KEY_ID: z.string().min(1),
  ENTITLEMENT_PREVIOUS_JWKS_PATH: z.string().optional(),

  OWNER_SESSION_SECRET: z.string().min(32),
  OWNER_SESSION_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),

  IDENTITY_BROKER_ISSUER: z.string().url(),
  IDENTITY_BROKER_PUBLIC_KEY_PATH: z.string().min(1),
  IDENTITY_PORTAL_AUDIENCE: z.string().min(1),

  ADMIN_API_TOKEN_SHA256: z.string().regex(/^[0-9a-f]{64}$/i),

  PAYMENT_PROVIDERS: list,
  DEFAULT_PAYMENT_PROVIDER: z.string().min(1),
  CHECKOUT_REDIRECT_URL: z.string().url(),
  PORTAL_URL: z.string().url().optional(),

  WOMPI_ENV: z.enum(['sandbox', 'production']).optional(),
  WOMPI_API_BASE: z.string().url().optional(),
  WOMPI_CHECKOUT_URL: z.string().url().default('https://checkout.wompi.co/p/'),
  WOMPI_PUBLIC_KEY: z.string().optional(),
  WOMPI_PRIVATE_KEY: z.string().optional(),
  WOMPI_INTEGRITY_SECRET: z.string().optional(),
  WOMPI_EVENTS_SECRET: z.string().optional(),
  WOMPI_TIMEOUT_MS: z.coerce.number().int().positive().default(10000),

  WORKER_ENABLED: bool(true),
  WORKER_INTERVAL_MS: z.coerce.number().int().min(1000).default(15000),
  /** Longest pause without pending work (default: fixed polling). Raise it with a serverless database. */
  WORKER_MAX_IDLE_MS: z.coerce.number().int().min(1000).max(3_600_000).default(15000),
  WORKER_BATCH_SIZE: z.coerce.number().int().min(1).max(1000).default(200),

  LEGACY_RIDES_ENABLED: bool(false)
})

export type Env = z.infer<typeof schema>

const WOMPI_PREFIXES = {
  sandbox: { pub: 'pub_test_', prv: 'prv_test_', integrity: 'test_integrity_', events: 'test_events_', host: 'sandbox.wompi.co' },
  production: { pub: 'pub_prod_', prv: 'prv_prod_', integrity: 'prod_integrity_', events: 'prod_events_', host: 'production.wompi.co' }
} as const

export class ConfigError extends Error {}

export const loadEnv = (source: NodeJS.ProcessEnv = process.env): Env => {
  const parsed = schema.safeParse(source)
  if (!parsed.success) {
    const names = parsed.error.issues.map(i => i.path.join('.')).join(', ')
    throw new ConfigError(`Invalid environment variables: ${names}`)
  }
  const env = parsed.data
  const problems: string[] = []

  if (env.NODE_ENV === 'production') {
    if (env.DATABASE_SSL !== 'verify-full') problems.push('DATABASE_SSL must be verify-full in production')
    if (env.PAYMENT_PROVIDERS.includes('fake')) problems.push('fake payment provider is not allowed in production')
    if (env.CORS_ALLOWED_ORIGINS.length === 0) problems.push('CORS_ALLOWED_ORIGINS is required in production')
    // Portal link codes travel in the URL fragment: never over plain HTTP.
    if (env.PORTAL_URL !== undefined && !env.PORTAL_URL.startsWith('https://')) problems.push('PORTAL_URL must use https in production')
  }
  if (env.PAYMENT_PROVIDERS.length === 0) problems.push('PAYMENT_PROVIDERS is empty')
  if (!env.PAYMENT_PROVIDERS.includes(env.DEFAULT_PAYMENT_PROVIDER)) problems.push('DEFAULT_PAYMENT_PROVIDER must be enabled')

  if (env.PAYMENT_PROVIDERS.includes('wompi')) {
    if (env.WOMPI_ENV === undefined || env.WOMPI_API_BASE === undefined) {
      problems.push('WOMPI_ENV and WOMPI_API_BASE are required')
    } else {
      const p = WOMPI_PREFIXES[env.WOMPI_ENV]
      // Keys and URL must belong to the same environment (Wompi "Ambientes y llaves").
      if (!new URL(env.WOMPI_API_BASE).host.endsWith(p.host)) problems.push('WOMPI_API_BASE does not match WOMPI_ENV')
      if (!(env.WOMPI_PUBLIC_KEY ?? '').startsWith(p.pub)) problems.push('WOMPI_PUBLIC_KEY does not match WOMPI_ENV')
      if (!(env.WOMPI_PRIVATE_KEY ?? '').startsWith(p.prv)) problems.push('WOMPI_PRIVATE_KEY does not match WOMPI_ENV')
      if (!(env.WOMPI_INTEGRITY_SECRET ?? '').startsWith(p.integrity)) problems.push('WOMPI_INTEGRITY_SECRET does not match WOMPI_ENV')
      if (!(env.WOMPI_EVENTS_SECRET ?? '').startsWith(p.events)) problems.push('WOMPI_EVENTS_SECRET does not match WOMPI_ENV')
      // Wompi's checkout answers 403 when redirect-url points to a loopback host.
      if (['localhost', '127.0.0.1', '[::1]'].includes(new URL(env.CHECKOUT_REDIRECT_URL).hostname)) problems.push('CHECKOUT_REDIRECT_URL cannot be a loopback address with wompi')
      if (env.NODE_ENV !== 'production' && env.WOMPI_ENV === 'production') problems.push('production Wompi keys are only allowed with NODE_ENV=production')
    }
  }
  if (problems.length > 0) throw new ConfigError(`Unsafe configuration: ${problems.join('; ')}`)
  return env
}
