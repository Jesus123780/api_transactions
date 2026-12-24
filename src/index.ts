import { ConfigError, loadEnv } from './config/env'
import { createLogger } from './shared/logger'
import { createSequelize } from './shared/db/sequelize'
import { createApp } from './server'
import { startWorkerLoop, type WorkerLoop } from './server/worker-loop'
import { buildBilling } from './modules/billing/main/container'
import { Ed25519EntitlementSigner } from './modules/billing/infrastructure/signing/ed25519-signer'
import { BrokerAssertionVerifier, HmacOwnerSessions } from './modules/billing/infrastructure/identity/broker-identity'
import { createWompiProvider } from './modules/billing/infrastructure/payments/wompi/wompi-provider'
import { FakeGateway } from './modules/billing/infrastructure/payments/fake/fake-provider'
import { type PaymentProvider } from './modules/billing/application/ports/services'

const required = <T>(value: T | undefined, name: string): T => {
  if (value === undefined) throw new ConfigError(`Missing environment variable: ${name}`)
  return value
}

const main = async (): Promise<void> => {
  if (process.env.NODE_ENV !== 'production') (await import('dotenv')).config()
  const env = loadEnv()
  const logger = createLogger(env.LOG_LEVEL)
  const clock = { now: () => new Date() }

  const sequelize = createSequelize({ url: env.DATABASE_URL, ssl: env.DATABASE_SSL, caPath: env.DATABASE_CA_CERT_PATH, poolMax: env.DATABASE_POOL_MAX })
  await sequelize.authenticate()

  const providers: PaymentProvider[] = []
  if (env.PAYMENT_PROVIDERS.includes('wompi')) {
    providers.push(createWompiProvider({
      environment: required(env.WOMPI_ENV, 'WOMPI_ENV'),
      apiBase: required(env.WOMPI_API_BASE, 'WOMPI_API_BASE'),
      checkoutUrl: env.WOMPI_CHECKOUT_URL,
      publicKey: required(env.WOMPI_PUBLIC_KEY, 'WOMPI_PUBLIC_KEY'),
      privateKey: required(env.WOMPI_PRIVATE_KEY, 'WOMPI_PRIVATE_KEY'),
      integritySecret: required(env.WOMPI_INTEGRITY_SECRET, 'WOMPI_INTEGRITY_SECRET'),
      eventsSecret: required(env.WOMPI_EVENTS_SECRET, 'WOMPI_EVENTS_SECRET'),
      timeoutMs: env.WOMPI_TIMEOUT_MS
    }))
  }
  if (env.PAYMENT_PROVIDERS.includes('fake')) providers.push(new FakeGateway().provider())

  const billing = buildBilling({
    sequelize,
    clock,
    logger,
    config: { issuer: env.BILLING_ISSUER, portalAudience: env.IDENTITY_PORTAL_AUDIENCE, checkoutRedirectUrl: env.CHECKOUT_REDIRECT_URL, defaultProvider: env.DEFAULT_PAYMENT_PROVIDER, portalUrl: env.PORTAL_URL ?? null },
    signer: Ed25519EntitlementSigner.fromFiles(env.ENTITLEMENT_SIGNING_KEY_PATH, env.ENTITLEMENT_KEY_ID, env.ENTITLEMENT_PREVIOUS_JWKS_PATH),
    identity: BrokerAssertionVerifier.fromFile(env.IDENTITY_BROKER_ISSUER, env.IDENTITY_BROKER_PUBLIC_KEY_PATH, clock),
    sessions: new HmacOwnerSessions(env.OWNER_SESSION_SECRET, env.OWNER_SESSION_TTL_SECONDS, env.BILLING_ISSUER, clock),
    providers,
    manualProviderEnabled: env.PAYMENT_PROVIDERS.includes('manual')
  })

  const legacyRouter = env.LEGACY_RIDES_ENABLED ? (await import('./modules/legacy-rides/routes')).legacyRouter() : undefined
  let worker: WorkerLoop | undefined
  const app = createApp({ billing, adminTokenSha256: env.ADMIN_API_TOKEN_SHA256, logger, corsOrigins: env.CORS_ALLOWED_ORIGINS, trustProxy: env.TRUST_PROXY, legacyRouter, docsEnabled: env.NODE_ENV !== 'production', onBillingRequest: () => { worker?.wake() } })
  const server = app.listen(env.PORT, () => { logger.info('server started', { port: env.PORT }) })

  // In-process worker (single small instance at start). Overlapping ticks are skipped; SKIP LOCKED makes
  // several instances safe. Split it into its own service only when metrics justify it.
  let lastPurge = 0
  if (env.WORKER_ENABLED) {
    worker = startWorkerLoop({
      intervalMs: env.WORKER_INTERVAL_MS,
      maxIdleMs: Math.max(env.WORKER_INTERVAL_MS, env.WORKER_MAX_IDLE_MS),
      nextDueAt: async () => await billing.repo.nextPendingAt(),
      onError: e => { logger.error('worker tick failed', { error: e }) },
      tick: async () => {
        const r = await billing.scheduler.runOnce(env.WORKER_BATCH_SIZE)
        if (r.tasks + r.outbox > 0) logger.info('worker tick', r)
        if (Date.now() - lastPurge > 3600_000) { lastPurge = Date.now(); await billing.repo.purgeExpired(new Date()) }
        return r.tasks + r.outbox
      }
    })
  }

  const shutdown = (signal: string): void => {
    logger.info('shutting down', { signal })
    worker?.stop()
    server.close(() => { void sequelize.close().finally(() => process.exit(0)) })
    setTimeout(() => process.exit(1), 15_000).unref()
  }
  process.on('SIGTERM', () => { shutdown('SIGTERM') })
  process.on('SIGINT', () => { shutdown('SIGINT') })
}

main().catch(e => {
  // Config errors list variable names only, never values.
  process.stderr.write(`${e instanceof ConfigError ? e.message : 'startup failed: ' + String((e as Error).message)}\n`)
  process.exit(1)
})
