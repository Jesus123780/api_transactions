import { createHash, generateKeyPairSync, type KeyObject, randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import request from 'supertest'
import { type Sequelize } from 'sequelize'
import { DateTime } from 'luxon'
import { signJws } from '../../src/shared/crypto/jws'
import { createSequelize } from '../../src/shared/db/sequelize'
import { createLogger } from '../../src/shared/logger'
import { createApp } from '../../src/server'
import { buildBilling, type BillingServices } from '../../src/modules/billing/main/container'
import { Ed25519EntitlementSigner } from '../../src/modules/billing/infrastructure/signing/ed25519-signer'
import { BrokerAssertionVerifier, HmacOwnerSessions } from '../../src/modules/billing/infrastructure/identity/broker-identity'
import { FakeGateway } from '../../src/modules/billing/infrastructure/payments/fake/fake-provider'
import { type BillingInterval } from '../../src/modules/billing/domain/interval'

/** Only errors are printed, so unexpected failures stay visible without noisy test output. */
const testLogger = createLogger('error', l => { process.stderr.write(`${l}\n`) })

export const BOGOTA = 'America/Bogota'
/** Bogotá wall time → UTC Date. */
export const bog = (iso: string): Date => DateTime.fromISO(iso, { zone: BOGOTA }).toUTC().toJSDate()

export class TestClock {
  constructor (private t: Date) {}
  now (): Date { return new Date(this.t.getTime()) }
  set (d: Date): void { this.t = new Date(d.getTime()) }
  advance (ms: number): void { this.t = new Date(this.t.getTime() + ms) }
}

export const ADMIN_TOKEN = 'test-admin-token-not-a-secret'
const BROKER_ISSUER = 'https://broker.test'
const PORTAL_AUD = 'portal-audience-test'
const ISSUER = 'https://billing.test'

export interface Device { installationId: string, privateKey: KeyObject, publicPem: string }

/** Tables truncated between tests. Plain SQL: TRUNCATE has no model-level equivalent and keeps tests isolated. */
const TABLES = ['manual_payment_confirmations', 'audit_log', 'idempotency_keys', 'domain_events', 'due_tasks', 'charge_authorizations', 'credit_notes', 'electronic_invoices',
  'provider_events', 'payment_incidents', 'refunds', 'payment_receipts', 'payment_applications', 'provider_transactions', 'payment_attempts', 'obligations',
  'scheduled_price_changes', 'subscriptions', 'trials', 'plan_prices', 'plans', 'used_token_ids', 'installations', 'stores', 'owner_accounts']

const DEFAULT_SETTINGS: Record<string, unknown> = {
  trialDays: 15,
  defaultGraceDays: 0,
  timezone: BOGOTA,
  offlineMaxSeconds: 604800,
  refreshSeconds: 3600,
  openOrdersGraceSeconds: 7200,
  enforcementModeDefault: 'ENFORCE',
  enforcementKillSwitch: false,
  reminderOffsetsDays: [3, 1],
  checkoutExpirationMinutes: 60,
  trialPlanCode: null,
  trialPlanCodeByProduct: {},
  trialDaysByProduct: {},
  reconcileWindowHours: 24
}

export class Harness {
  readonly clock = new TestClock(bog('2027-03-01T09:00:00'))
  readonly gateway = new FakeGateway()
  readonly sequelize: Sequelize
  readonly services: BillingServices
  /**
   * One server bound to 127.0.0.1. supertest's default (listen(0) per request on `::`) can collide on
   * macOS with another local process holding the same port on 127.0.0.1, which answered with stray 404s.
   */
  readonly app: Server
  private readonly brokerKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
  private readonly signingKey = generateKeyPairSync('ed25519')

  constructor () {
    const url = process.env.TEST_DATABASE_URL
    if (url === undefined) throw new Error('TEST_DATABASE_URL not set (global setup did not run)')
    this.sequelize = createSequelize({ url, ssl: 'disable', poolMax: 20 })
    this.services = buildBilling({
      sequelize: this.sequelize,
      clock: this.clock,
      logger: testLogger,
      config: { issuer: ISSUER, portalAudience: PORTAL_AUD, checkoutRedirectUrl: 'https://portal.test/return', defaultProvider: 'fake', portalUrl: 'https://portal.test/owner' },
      signer: new Ed25519EntitlementSigner(this.signingKey.privateKey, 'k1'),
      identity: new BrokerAssertionVerifier(BROKER_ISSUER, this.brokerKey.publicKey, this.clock),
      sessions: new HmacOwnerSessions('x'.repeat(48), 900, ISSUER, this.clock),
      providers: [this.gateway.provider()],
      manualProviderEnabled: true
    })
    this.app = createServer(createApp({ billing: this.services, adminTokenSha256: createHash('sha256').update(ADMIN_TOKEN).digest('hex'), logger: testLogger, corsOrigins: [], trustProxy: false, docsEnabled: true })).listen(0, '127.0.0.1')
  }

  get issuer (): string { return ISSUER }

  async reset (settings: Record<string, unknown> = {}): Promise<void> {
    await this.sequelize.query(`TRUNCATE ${TABLES.join(', ')} RESTART IDENTITY CASCADE`)
    for (const [key, value] of Object.entries({ ...DEFAULT_SETTINGS, ...settings })) {
      await this.sequelize.query('UPDATE billing_settings SET value = $1::jsonb WHERE key = $2', { bind: [JSON.stringify(value), key] })
    }
    this.gateway.transactions.clear()
    this.gateway.failQueries = false
  }

  async close (): Promise<void> {
    await new Promise<void>(resolve => { this.app.close(() => { resolve() }) })
    await this.sequelize.close()
  }

  /** Broker-style RS256 assertion (same claims as auth-broker-service). */
  assertion (sub: string, aud: string, overrides: Record<string, unknown> = {}): string {
    const now = Math.floor(this.clock.now().getTime() / 1000)
    return signJws({ alg: 'RS256', typ: 'JWT' }, { iss: BROKER_ISSUER, aud, sub, email: `${sub}@example.test`, email_verified: true, jti: randomUUID(), iat: now, exp: now + 60, ...overrides }, this.brokerKey.privateKey)
  }

  newDevice (): Device {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    return { installationId: randomUUID(), privateKey, publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString() }
  }

  deviceProof (d: Device, ownerSub: string, overrides: Record<string, unknown> = {}): string {
    const now = Math.floor(this.clock.now().getTime() / 1000)
    return signJws({ alg: 'EdDSA' }, { iss: d.installationId, aud: 'billing-enroll', sub: ownerSub, jti: randomUUID(), iat: now, exp: now + 120, ...overrides }, d.privateKey)
  }

  deviceToken (d: Device, overrides: Record<string, unknown> = {}): string {
    const now = Math.floor(this.clock.now().getTime() / 1000)
    return signJws({ alg: 'EdDSA' }, { iss: d.installationId, aud: 'billing', jti: randomUUID(), iat: now, exp: now + 120, ...overrides }, d.privateKey)
  }

  async ownerToken (sub: string): Promise<string> {
    const res = await request(this.app).post('/api/v1/billing/auth/owner/session').send({ assertion: this.assertion(sub, PORTAL_AUD) })
    if (res.status !== 201) throw new Error(`owner session failed: ${res.status} ${JSON.stringify(res.body)}`)
    return res.body.token as string
  }

  async enroll (d: Device, ownerSub: string, store: { localStoreId: string, name: string } | { storeId: string }, product?: 'POS' | 'PARKING'): Promise<{ storeId: string, ownerId: string }> {
    const res = await this.enrollRaw(d, ownerSub, store, product)
    if (res.status !== 201) throw new Error(`enroll failed ${res.status} ${JSON.stringify(res.body)}`)
    return res.body as { storeId: string, ownerId: string }
  }

  async enrollRaw (d: Device, ownerSub: string, store: { localStoreId: string, name: string } | { storeId: string }, product?: 'POS' | 'PARKING'): Promise<request.Response> {
    return await request(this.app).post('/api/v1/billing/installations/enroll').send({
      assertion: this.assertion(ownerSub, d.installationId),
      installationId: d.installationId,
      devicePublicKey: d.publicPem,
      deviceProof: this.deviceProof(d, ownerSub),
      store,
      ...(product !== undefined ? { product } : {})
    })
  }

  async activateTrial (d: Device): Promise<request.Response> {
    return await request(this.app).post('/api/v1/billing/device/trial').set('Authorization', `Bearer ${this.deviceToken(d)}`)
  }

  async permit (d: Device): Promise<{ permit: string, claims: Record<string, any> }> {
    const res = await request(this.app).get('/api/v1/billing/device/entitlement').set('Authorization', `Bearer ${this.deviceToken(d)}`).expect(200)
    return res.body as { permit: string, claims: Record<string, any> }
  }

  /** Creates and publishes a plan price through the admin API. */
  async price (interval: BillingInterval, amountCents: number, planCode = 'pos-basic', limits: Record<string, unknown> = {}, product: 'POS' | 'PARKING' = 'POS'): Promise<string> {
    const admin = `Bearer ${ADMIN_TOKEN}`
    let plan = await this.services.repo.findPlanByCode(planCode)
    if (plan === null) {
      const res = await request(this.app).post('/api/v1/billing/admin/plans').set('Authorization', admin).send({ code: planCode, name: planCode, limits, product }).expect(201)
      plan = res.body
    }
    const code = `${planCode}-${interval.unit.toLowerCase()}-${interval.count}-${randomUUID().slice(0, 8)}`
    const res = await request(this.app).post(`/api/v1/billing/admin/plans/${(plan as { id: string }).id}/prices`).set('Authorization', admin)
      .send({ code, interval, amountCents, currency: 'COP', label: `${interval.count} ${interval.unit}` }).expect(201)
    await request(this.app).post(`/api/v1/billing/admin/prices/${res.body.id as string}/publish`).set('Authorization', admin).expect(204)
    return res.body.id as string
  }

  async checkout (ownerToken: string, storeId: string, priceId?: string, key: string = randomUUID()): Promise<request.Response> {
    return await request(this.app).post(`/api/v1/billing/owner/stores/${storeId}/checkout`).set('Authorization', `Bearer ${ownerToken}`).set('Idempotency-Key', key).send(priceId !== undefined ? { priceId } : {})
  }

  /** Simulates the provider approving at the current clock and notifying via signed webhook. */
  async payAndNotify (reference: string, amountCents: number, status: 'APPROVED' | 'DECLINED' = 'APPROVED'): Promise<string> {
    const tx = this.gateway.pay(reference, amountCents, status, this.clock.now())
    await this.webhook(tx.providerTxId)
    return tx.providerTxId
  }

  async webhook (providerTxId: string): Promise<request.Response> {
    const tx = this.gateway.transactions.get(providerTxId)
    if (tx === undefined) throw new Error('unknown fake tx')
    const ev = this.gateway.event(tx)
    const res = await request(this.app).post('/api/v1/billing/webhooks/fake').set(ev.headers).set('Content-Type', 'application/json').send(ev.body.toString('utf8'))
    await this.drain()
    return res
  }

  /** Runs the scheduler until no due work is left (bounded). */
  async drain (): Promise<void> {
    for (let i = 0; i < 20; i++) {
      const r = await this.services.scheduler.runOnce()
      if (r.tasks === 0 && r.outbox === 0) return
    }
  }

  async subscription (storeId: string): Promise<Record<string, any>> {
    const sub = await this.services.repo.findSubscriptionByStore(storeId)
    return sub as unknown as Record<string, any>
  }
}

export const iso = (d: Date | string | null | undefined): string | null => (d === null || d === undefined ? null : new Date(d).toISOString())
