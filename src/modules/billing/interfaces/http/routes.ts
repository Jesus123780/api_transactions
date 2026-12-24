import express, { type Router } from 'express'
import { z } from 'zod'
import { INTERVAL_UNITS } from '../../domain/interval'
import { PRODUCTS } from '../../domain/product'
import { type OwnerPermission, type OwnerPrincipal } from '../../domain/owner-access'
import { type BillingServices } from '../../main/container'
import { AuthenticationError } from '../../application/use-cases/accounts'
import { type InstallationRecord } from '../../application/ports/repositories'
import { ah, type AuthedRequest, deviceAuth, idempotent, requireAdmin, requireOwner } from './middleware'

/** Accessors for values set by the auth middleware; a missing value is an authentication failure, never a crash. */
const ownerOf = (req: AuthedRequest): string => { if (req.ownerId === undefined) throw new AuthenticationError('owner session required'); return req.ownerId }
const principalOf = (req: AuthedRequest): OwnerPrincipal => { if (req.owner === undefined) throw new AuthenticationError('owner session required'); return req.owner }
const installationOf = (req: AuthedRequest): InstallationRecord => { if (req.installation === undefined) throw new AuthenticationError('device authentication required'); return req.installation }
const adminOf = (req: AuthedRequest): string => { if (req.adminActor === undefined) throw new AuthenticationError('admin authentication required'); return req.adminActor }

const uuid = z.string().uuid()
const product = z.enum(PRODUCTS)
const intervalSchema = z.object({ unit: z.enum(INTERVAL_UNITS as [string, ...string[]]), count: z.number().int().positive() }).transform(v => v as { unit: 'DAY' | 'WEEK' | 'MONTH', count: number })

const serializeAccess = (a: { allowed: boolean, status: string, reason: string | null, entitledUntil: Date | null, trialEndsAt: Date | null, coverageEndsAt: Date | null }): Record<string, unknown> => ({
  allowed: a.allowed,
  status: a.status,
  reason: a.reason,
  entitledUntil: a.entitledUntil?.toISOString() ?? null,
  trialEndsAt: a.trialEndsAt?.toISOString() ?? null,
  coverageEndsAt: a.coverageEndsAt?.toISOString() ?? null
})

/** Versioned billing API: /api/v1/billing. Owner, device, provider and platform-admin surfaces are separated. */
export const billingRouter = (s: BillingServices, adminTokenSha256: string): Router => {
  const r = express.Router()
  const json = express.json({ limit: '64kb' })
  const owner = requireOwner(s.accounts)
  const admin = requireAdmin(adminTokenSha256)
  const idem = idempotent(s.deps.repo)
  /** Authorizes the :storeId of an owner route for the session (ownership, store binding and scope). */
  const storeFor = async (req: AuthedRequest, need: OwnerPermission): Promise<string> => {
    const storeId = uuid.parse(req.params.storeId)
    await s.accounts.authorizeStore(principalOf(req), storeId, need)
    return storeId
  }

  /* ------------------------------------------------ provider webhooks (raw body for signature checks) */
  r.post('/webhooks/:provider', express.raw({ type: '*/*', limit: '64kb' }), ah(async (req, res) => {
    const provider = z.string().regex(/^[a-z0-9-]{2,32}$/).parse(req.params.provider)
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.from('')
    const result = await s.payments.ingestWebhook(provider, body, req.headers)
    // Acknowledge quickly; processing happens from the durable inbox.
    const eventId = result.eventId
    if (eventId !== null) setImmediate(() => { s.payments.processInboxEvent(eventId).catch(() => {}) })
    res.status(200).json({ received: true, duplicate: !result.stored })
  }))

  r.use(json)

  /* ------------------------------------------------ public */
  r.get('/plans', ah(async (req, res) => {
    const q = z.object({ product: product.default('POS') }).parse(req.query)
    res.json({ product: q.product, prices: await s.catalog.listCatalog(q.product) })
  }))
  r.get('/jwks', (_req, res) => { res.setHeader('Cache-Control', 'public, max-age=300'); res.json(s.deps.signer.jwks()) })

  r.post('/auth/owner/session', ah(async (req, res) => {
    const body = z.object({ assertion: z.string().min(20).max(16384) }).parse(req.body)
    const session = await s.accounts.startOwnerSession(body.assertion)
    res.status(201).json({ token: session.token, expiresAt: session.expiresAt.toISOString(), ownerId: session.ownerId })
  }))

  r.post('/auth/portal-link/exchange', ah(async (req, res) => {
    const body = z.object({ code: z.string().min(20).max(4096) }).strict().parse(req.body)
    const session = await s.accounts.exchangePortalLink(body.code)
    res.setHeader('Cache-Control', 'no-store')
    res.status(201).json({ token: session.token, expiresAt: session.expiresAt.toISOString(), ownerId: session.ownerId, storeId: session.storeId, scope: session.scope })
  }))

  r.post('/installations/enroll', ah(async (req, res) => {
    const body = z.object({
      assertion: z.string().min(20).max(16384),
      installationId: uuid,
      devicePublicKey: z.string().min(40).max(4096),
      deviceProof: z.string().min(20).max(4096),
      store: z.union([z.object({ storeId: uuid }), z.object({ localStoreId: z.string().min(1).max(64), name: z.string().min(1).max(120) })]),
      product: product.optional()
    }).parse(req.body)
    res.status(201).json(await s.accounts.enrollInstallation(body))
  }))

  /* ------------------------------------------------ device (POS backend) */
  r.post('/device/trial', deviceAuth(s.accounts, true), ah(async (req, res) => {
    const result = await s.subscriptions.activateTrial(installationOf(req))
    const permit = await s.subscriptions.issuePermit(installationOf(req))
    res.status(result.created ? 201 : 200).json({
      trial: result.trial === null ? null : { startedAt: result.trial.startedAt.toISOString(), endsAt: result.trial.endsAt.toISOString() },
      created: result.created,
      permit: permit.token
    })
  }))

  r.get('/device/entitlement', deviceAuth(s.accounts, false), ah(async (req, res) => {
    const permit = await s.subscriptions.issuePermit(installationOf(req))
    res.setHeader('Cache-Control', 'no-store')
    res.json({ permit: permit.token, claims: permit.claims })
  }))

  r.post('/device/portal-link', deviceAuth(s.accounts, true), ah(async (req, res) => {
    const body = z.object({ scope: z.enum(['PAY', 'MANAGE']).default('PAY') }).strict().parse(req.body ?? {})
    const link = await s.accounts.issuePortalLink(installationOf(req), body.scope)
    res.setHeader('Cache-Control', 'no-store')
    res.status(201).json({ code: link.code, url: link.url, expiresAt: link.expiresAt.toISOString(), scope: link.scope })
  }))

  /* ------------------------------------------------ owner portal */
  r.get('/owner/stores', owner, ah(async (req, res) => {
    const p = principalOf(req)
    const stores = (await s.accounts.listStores(p.ownerId)).filter(x => p.storeId === null || x.id === p.storeId)
    res.json({ stores: stores.map(x => ({ id: x.id, name: x.name, localStoreId: x.localStoreId, product: x.product })) })
  }))

  r.get('/owner/stores/:storeId/subscription', owner, ah(async (req, res) => {
    const o = await s.subscriptions.overview(await storeFor(req, 'PAY'))
    res.json({
      storeId: o.storeId,
      access: serializeAccess(o.access),
      trial: o.trial === null ? null : { startedAt: o.trial.startedAt.toISOString(), endsAt: o.trial.endsAt.toISOString() },
      subscription: o.subscription === null ? null : { ...o.subscription, coverageEndsAt: o.subscription.coverageEndsAt?.toISOString() ?? null },
      openObligation: o.openObligation,
      scheduledChange: o.scheduledChange === null ? null : { ...o.scheduledChange, effectiveAt: o.scheduledChange.effectiveAt.toISOString() },
      nextChargeAt: o.nextChargeAt?.toISOString() ?? null,
      accessEndsAt: o.accessEndsAt?.toISOString() ?? null
    })
  }))

  r.post('/owner/stores/:storeId/checkout', owner, idem, ah(async (req, res) => {
    const body = z.object({ priceId: uuid.optional(), provider: z.string().regex(/^[a-z0-9-]{2,32}$/).optional() }).parse(req.body ?? {})
    res.status(201).json(await s.checkout.startCheckout(ownerOf(req), await storeFor(req, 'PAY'), body))
  }))

  r.get('/owner/checkout-attempts/:attemptId', owner, ah(async (req, res) => {
    const txId = typeof req.query.providerTransactionId === 'string' ? req.query.providerTransactionId.slice(0, 64) : undefined
    res.json(await s.checkout.getAttempt(ownerOf(req), uuid.parse(req.params.attemptId), txId, principalOf(req).storeId))
  }))

  r.post('/owner/stores/:storeId/price-change', owner, idem, ah(async (req, res) => {
    const body = z.object({ priceId: uuid }).parse(req.body)
    const change = await s.subscriptions.schedulePriceChange(ownerOf(req), await storeFor(req, 'MANAGE'), body.priceId)
    res.status(202).json({ scheduledChange: { ...change, effectiveAt: change.effectiveAt.toISOString() } })
  }))

  r.delete('/owner/stores/:storeId/price-change', owner, ah(async (req, res) => {
    await s.subscriptions.cancelPriceChange(ownerOf(req), await storeFor(req, 'MANAGE'))
    res.status(204).end()
  }))

  r.post('/owner/stores/:storeId/renewal', owner, idem, ah(async (req, res) => {
    const body = z.object({ renew: z.boolean() }).parse(req.body)
    await s.subscriptions.setRenewal(ownerOf(req), await storeFor(req, 'MANAGE'), body.renew)
    res.status(200).json({ renew: body.renew })
  }))

  r.get('/owner/stores/:storeId/receipts', owner, ah(async (req, res) => {
    const receipts = await s.checkout.listReceipts(await storeFor(req, 'PAY'))
    res.json({
      receipts: receipts.map(x => ({ ...x, periodStartAt: x.periodStartAt.toISOString(), periodEndAt: x.periodEndAt.toISOString(), issuedAt: x.issuedAt.toISOString() })),
      notice: 'Payment receipt. Not an electronic invoice.'
    })
  }))

  r.get('/owner/stores/:storeId/installations', owner, ah(async (req, res) => {
    const list = await s.accounts.listInstallations(ownerOf(req), await storeFor(req, 'MANAGE'))
    res.json({ installations: list.map(i => ({ installationId: i.installationId, status: i.status, enrolledAt: i.enrolledAt.toISOString(), revokedAt: i.revokedAt?.toISOString() ?? null })) })
  }))

  r.delete('/owner/stores/:storeId/installations/:installationId', owner, ah(async (req, res) => {
    await s.accounts.revokeInstallation(ownerOf(req), await storeFor(req, 'MANAGE'), uuid.parse(req.params.installationId))
    res.status(204).end()
  }))

  /* ------------------------------------------------ platform admin */
  r.post('/admin/plans', admin, ah(async (req, res) => {
    const body = z.object({
      code: z.string(),
      name: z.string().min(1).max(120),
      product: product.optional(),
      description: z.string().max(2000).optional(),
      limits: z.record(z.string(), z.union([z.number().int().nonnegative(), z.boolean(), z.string().max(200)])).optional(),
      features: z.array(z.string().max(64)).max(100).optional()
    }).parse(req.body)
    res.status(201).json(await s.catalog.createPlan(adminOf(req), body))
  }))

  r.post('/admin/plans/:planId/prices', admin, ah(async (req, res) => {
    const body = z.object({
      code: z.string(),
      interval: intervalSchema,
      amountCents: z.number().int().positive(),
      currency: z.string().regex(/^[A-Z]{3}$/),
      graceDays: z.number().int().min(0).max(60).nullable().optional(),
      label: z.string().min(1).max(120)
    }).parse(req.body)
    res.status(201).json(await s.catalog.createPrice(adminOf(req), { ...body, planId: uuid.parse(req.params.planId) }))
  }))

  r.post('/admin/prices/:priceId/:action(publish|retire)', admin, ah(async (req, res) => {
    await s.catalog.setPriceStatus(adminOf(req), uuid.parse(req.params.priceId), req.params.action === 'publish' ? 'PUBLISHED' : 'RETIRED')
    res.status(204).end()
  }))

  r.get('/admin/settings', admin, ah(async (_req, res) => { res.json(await s.catalog.getSettings()) }))
  r.patch('/admin/settings', admin, ah(async (req, res) => {
    const body = z.object({
      trialDays: z.number().int().optional(),
      defaultGraceDays: z.number().int().optional(),
      timezone: z.string().optional(),
      offlineMaxSeconds: z.number().int().optional(),
      refreshSeconds: z.number().int().optional(),
      openOrdersGraceSeconds: z.number().int().optional(),
      enforcementModeDefault: z.enum(['OBSERVE', 'ENFORCE']).optional(),
      enforcementKillSwitch: z.boolean().optional(),
      reminderOffsetsDays: z.array(z.number().int().min(0).max(60)).max(10).optional(),
      checkoutExpirationMinutes: z.number().int().optional(),
      trialPlanCode: z.string().nullable().optional(),
      trialPlanCodeByProduct: z.record(z.string(), z.string().nullable()).optional(),
      trialDaysByProduct: z.record(z.string(), z.number().int()).optional(),
      reconcileWindowHours: z.number().int().min(1).max(168).optional()
    }).strict().parse(req.body)
    res.json(await s.catalog.updateSettings(adminOf(req), body))
  }))

  r.post('/admin/stores/:storeId/hold', admin, ah(async (req, res) => {
    const body = z.object({ hold: z.boolean(), reason: z.string().max(500).nullable().optional() }).parse(req.body)
    await s.subscriptions.setAdminHold(adminOf(req), uuid.parse(req.params.storeId), body.hold, body.reason ?? null)
    res.status(204).end()
  }))

  r.put('/admin/stores/:storeId/enforcement', admin, ah(async (req, res) => {
    const body = z.object({ mode: z.enum(['OBSERVE', 'ENFORCE']).nullable() }).parse(req.body)
    await s.subscriptions.setEnforcementMode(adminOf(req), uuid.parse(req.params.storeId), body.mode)
    res.status(204).end()
  }))

  r.post('/admin/manual-payments', admin, ah(async (req, res) => {
    const body = z.object({ reference: z.string().min(4).max(80), amountCents: z.number().int().positive(), currency: z.string().regex(/^[A-Z]{3}$/), status: z.enum(['APPROVED', 'DECLINED', 'VOIDED']), externalRef: z.string().min(4).max(64) }).parse(req.body)
    const outcome = await s.recordManualPayment(adminOf(req), body)
    res.status(201).json({ outcome })
  }))

  r.get('/admin/incidents', admin, ah(async (req, res) => {
    const q = z.object({ status: z.enum(['OPEN', 'RESOLVED']).optional(), storeId: uuid.optional(), limit: z.coerce.number().int().min(1).max(500).optional() }).parse(req.query)
    res.json({ incidents: await s.incidents.list(q) })
  }))

  r.post('/admin/incidents/:incidentId/resolve', admin, ah(async (req, res) => {
    const body = z.object({ resolution: z.enum(['REFUND', 'CREDIT_NEXT_PERIOD', 'NO_ACTION']), note: z.string().min(3).max(500) }).strict().parse(req.body)
    res.json(await s.incidents.resolve(adminOf(req), uuid.parse(req.params.incidentId), body))
  }))

  /** Support recovery: verify a transaction id given by the owner (receipt) with the provider and apply it. */
  r.post('/admin/payments/sync', admin, ah(async (req, res) => {
    const body = z.object({ provider: z.string().regex(/^[a-z0-9-]{2,32}$/), providerTransactionId: z.string().min(1).max(128) }).strict().parse(req.body)
    const outcome = await s.payments.syncTransaction(body.provider, body.providerTransactionId)
    await s.deps.repo.audit({ actorType: 'ADMIN', actorId: adminOf(req), action: 'payment.manual_sync', subjectType: 'provider_tx', subjectId: body.providerTransactionId, data: { provider: body.provider, outcome } })
    res.json({ outcome })
  }))

  r.post('/admin/jobs/run', admin, ah(async (_req, res) => { res.json(await s.scheduler.runOnce()) }))

  return r
}
