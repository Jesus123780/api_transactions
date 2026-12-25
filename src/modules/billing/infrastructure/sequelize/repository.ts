import { Op, type Sequelize, Transaction, UniqueConstraintError } from 'sequelize'
import { type Product } from '../../domain/product'
import { DomainError } from '../../domain/errors'
import { type BillingInterval, type IntervalUnit } from '../../domain/interval'
import { type ProviderTxStatus } from '../../domain/payment'
import { type PriceSnapshot, type SubscriptionState, type SubscriptionStatus, type Trial } from '../../domain/subscription'
import { type EnforcementMode } from '../../domain/entitlement'
import type * as P from '../../application/ports/repositories'
import { type Clock } from '../../application/ports/services'
import { type BillingModels, type Row } from './models'

const toTx = (tx?: P.Tx): Transaction | undefined => tx as unknown as Transaction | undefined
const lockOpt = (tx?: P.Tx, lock?: boolean): { transaction?: Transaction, lock?: Transaction['LOCK']['UPDATE'] } =>
  tx !== undefined ? { transaction: toTx(tx), ...(lock === true ? { lock: Transaction.LOCK.UPDATE } : {}) } : {}
const num = (v: unknown): number => {
  const n = Number(v)
  if (!Number.isSafeInteger(n)) throw new Error('unsafe integer from database')
  return n
}
const date = (v: unknown): Date | null => (v === null || v === undefined ? null : new Date(v as string))
const toDate = (v: unknown): Date => new Date(v as string)
const g = (r: Row): Record<string, any> => r.get({ plain: true })

/* Explicit attribute lists: never SELECT *. */
const A = {
  owner: ['id', 'identityIssuer', 'identitySubject', 'email'],
  store: ['id', 'ownerId', 'product', 'localStoreId', 'name', 'adminHold', 'adminHoldReason', 'enforcementMode', 'entitlementSeq'],
  installation: ['id', 'installationId', 'storeId', 'publicKeyPem', 'status', 'enrolledAt', 'revokedAt'],
  plan: ['id', 'product', 'code', 'name', 'description', 'entitlements', 'status'],
  price: ['id', 'planId', 'code', 'version', 'intervalUnit', 'intervalCount', 'amountCents', 'currency', 'graceDays', 'label', 'status', 'publishedAt'],
  trial: ['storeId', 'startedAt', 'endsAt'],
  sub: ['id', 'storeId', 'status', 'currentPriceId', 'anchorAt', 'anchorIntervalUnit', 'anchorIntervalCount', 'periodsSinceAnchor', 'coverageEndsAt', 'graceDays', 'paidSeq', 'cancelAtPeriodEnd', 'reversed', 'version'],
  change: ['id', 'subscriptionId', 'newPriceId', 'effectiveAt', 'status'],
  obligation: ['id', 'subscriptionId', 'seq', 'priceId', 'priceSnapshot', 'amountCents', 'currency', 'status', 'periodStartAt', 'periodEndAt', 'paidAt', 'createdAt'],
  attempt: ['id', 'obligationId', 'storeId', 'provider', 'reference', 'status', 'amountCents', 'currency', 'expiresAt', 'checkout', 'lastProviderTxId', 'nextReconcileAt', 'createdAt'],
  ptx: ['id', 'provider', 'providerTxId', 'reference', 'status', 'amountCents', 'currency', 'paymentMethodType', 'finalizedAt'],
  application: ['id', 'obligationId', 'providerTransactionId', 'subscriptionId', 'periodStartAt', 'periodEndAt', 'appliedAt', 'reversedAt'],
  receipt: ['id', 'receiptNumber', 'storeId', 'applicationId', 'amountCents', 'currency', 'provider', 'providerTxId', 'periodStartAt', 'periodEndAt', 'issuedAt'],
  event: ['id', 'provider', 'eventKey', 'providerTxId', 'payload', 'attempts', 'processedAt'],
  task: ['id', 'kind', 'subjectId', 'runAt', 'attempts', 'payload'],
  outbox: ['id', 'type', 'aggregateId', 'payload', 'attempts'],
  idem: ['requestHash', 'state', 'statusCode', 'responseBody', 'createdAt'],
  manual: ['reference', 'providerTxId', 'amountCents', 'currency', 'status', 'confirmedAt'],
  incident: ['id', 'kind', 'storeId', 'providerTransactionId', 'obligationId', 'amountCents', 'currency', 'details', 'status', 'resolution', 'resolvedBy', 'resolutionNote', 'creditedApplicationId', 'createdAt', 'resolvedAt']
} as const
const attrs = (k: keyof typeof A): string[] => [...A[k]]

const SETTING_KEYS: Array<keyof P.BillingSettings> = ['trialDays', 'defaultGraceDays', 'timezone', 'offlineMaxSeconds', 'refreshSeconds', 'openOrdersGraceSeconds',
  'enforcementModeDefault', 'enforcementKillSwitch', 'reminderOffsetsDays', 'checkoutExpirationMinutes', 'trialPlanCode', 'trialPlanCodeByProduct', 'trialDaysByProduct', 'reconcileWindowHours']

/* ------------------------------------------------------------ mappers */
const mapStore = (r: Row): P.StoreRecord => { const x = g(r); return { id: x.id, ownerId: x.ownerId, product: x.product as Product, localStoreId: x.localStoreId, name: x.name, adminHold: x.adminHold, adminHoldReason: x.adminHoldReason, enforcementMode: x.enforcementMode as EnforcementMode | null, entitlementSeq: num(x.entitlementSeq) } }
const mapInstallation = (r: Row): P.InstallationRecord => { const x = g(r); return { id: x.id, installationId: x.installationId, storeId: x.storeId, publicKeyPem: x.publicKeyPem, status: x.status, enrolledAt: toDate(x.enrolledAt), revokedAt: date(x.revokedAt) } }
const mapPlan = (r: Row): P.PlanRecord => { const x = g(r); return { id: x.id, product: x.product as Product, code: x.code, name: x.name, description: x.description, entitlements: x.entitlements ?? {}, status: x.status } }
const mapPrice = (r: Row): P.PriceRecord => {
  const x = g(r)
  return { id: x.id, planId: x.planId, code: x.code, version: x.version, interval: { unit: x.intervalUnit as IntervalUnit, count: x.intervalCount }, amountCents: num(x.amountCents), currency: x.currency, graceDays: x.graceDays, label: x.label, status: x.status, publishedAt: date(x.publishedAt) }
}
const mapIncident = (r: Row): P.IncidentRecord => {
  const x = g(r)
  return {
    id: x.id,
    kind: x.kind,
    storeId: x.storeId,
    providerTransactionId: x.providerTransactionId,
    obligationId: x.obligationId,
    amountCents: x.amountCents === null ? null : num(x.amountCents),
    currency: x.currency,
    details: x.details ?? {},
    status: x.status,
    resolution: x.resolution,
    resolvedBy: x.resolvedBy,
    resolutionNote: x.resolutionNote,
    creditedApplicationId: x.creditedApplicationId,
    createdAt: toDate(x.createdAt),
    resolvedAt: date(x.resolvedAt)
  }
}
const mapTrial = (r: Row): Trial => { const x = g(r); return { storeId: x.storeId, startedAt: toDate(x.startedAt), endsAt: toDate(x.endsAt) } }
const mapSub = (r: Row): SubscriptionState => {
  const x = g(r)
  return {
    id: x.id,
    storeId: x.storeId,
    status: x.status as SubscriptionStatus,
    currentPriceId: x.currentPriceId,
    anchorAt: date(x.anchorAt),
    anchorInterval: x.anchorIntervalUnit !== null ? { unit: x.anchorIntervalUnit as IntervalUnit, count: x.anchorIntervalCount } : null,
    periodsSinceAnchor: x.periodsSinceAnchor,
    coverageEndsAt: date(x.coverageEndsAt),
    graceDays: x.graceDays,
    paidSeq: x.paidSeq,
    cancelAtPeriodEnd: x.cancelAtPeriodEnd,
    reversed: x.reversed,
    version: x.version
  }
}
const mapChange = (r: Row): P.ScheduledChangeRecord => { const x = g(r); return { id: x.id, subscriptionId: x.subscriptionId, newPriceId: x.newPriceId, effectiveAt: toDate(x.effectiveAt), status: x.status } }
const mapObligation = (r: Row): P.ObligationRecord => {
  const x = g(r)
  const snap = x.priceSnapshot as PriceSnapshot
  return { id: x.id, subscriptionId: x.subscriptionId, seq: x.seq, priceId: x.priceId, priceSnapshot: snap, amountCents: num(x.amountCents), currency: x.currency, status: x.status, periodStartAt: date(x.periodStartAt), periodEndAt: date(x.periodEndAt), paidAt: date(x.paidAt), createdAt: toDate(x.createdAt) }
}
const mapAttempt = (r: Row): P.AttemptRecord => {
  const x = g(r)
  return { id: x.id, obligationId: x.obligationId, storeId: x.storeId, provider: x.provider, reference: x.reference, status: x.status, amountCents: num(x.amountCents), currency: x.currency, expiresAt: toDate(x.expiresAt), checkout: x.checkout ?? {}, lastProviderTxId: x.lastProviderTxId, nextReconcileAt: date(x.nextReconcileAt), createdAt: toDate(x.createdAt) }
}
const mapPtx = (r: Row): P.ProviderTxRecord => { const x = g(r); return { id: x.id, provider: x.provider, providerTxId: x.providerTxId, reference: x.reference, status: x.status as ProviderTxStatus, amountCents: num(x.amountCents), currency: x.currency, paymentMethodType: x.paymentMethodType, finalizedAt: date(x.finalizedAt) } }
const mapApplication = (r: Row): P.ApplicationRecord => { const x = g(r); return { id: x.id, obligationId: x.obligationId, providerTransactionId: x.providerTransactionId, subscriptionId: x.subscriptionId, periodStartAt: toDate(x.periodStartAt), periodEndAt: toDate(x.periodEndAt), appliedAt: toDate(x.appliedAt), reversedAt: date(x.reversedAt) } }
const mapReceipt = (r: Row): P.ReceiptRecord => { const x = g(r); return { id: x.id, receiptNumber: num(x.receiptNumber), storeId: x.storeId, applicationId: x.applicationId, amountCents: num(x.amountCents), currency: x.currency, provider: x.provider, providerTxId: x.providerTxId, periodStartAt: toDate(x.periodStartAt), periodEndAt: toDate(x.periodEndAt), issuedAt: toDate(x.issuedAt) } }

export class SequelizeUnitOfWork implements P.UnitOfWork {
  constructor (private readonly sequelize: Sequelize) {}
  async run<T>(fn: (tx: P.Tx) => Promise<T>): Promise<T> {
    // READ COMMITTED + explicit row locks (FOR UPDATE) on the subscription/store rows.
    return await this.sequelize.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED }, async t => await fn(t as unknown as P.Tx))
  }
}

export class SequelizeBillingRepository implements P.BillingRepository {
  constructor (private readonly m: BillingModels, private readonly sequelize: Sequelize, private readonly clock: Clock) {}

  private now (): Date { return this.clock.now() }

  /* -------------------------------------------------------- settings */
  async getSettings (tx?: P.Tx): Promise<P.BillingSettings> {
    const rows = await this.m.Setting.findAll({ attributes: ['key', 'value'], ...lockOpt(tx) })
    const map = new Map(rows.map(r => [g(r).key as string, g(r).value as unknown]))
    const out: Record<string, unknown> = {}
    for (const k of SETTING_KEYS) {
      if (!map.has(k)) throw new Error(`billing setting missing: ${k}`)
      out[k] = map.get(k)
    }
    return out as unknown as P.BillingSettings
  }

  async updateSettings (patch: Partial<P.BillingSettings>, actor: string, tx: P.Tx): Promise<void> {
    for (const [key, value] of Object.entries(patch)) {
      if (!SETTING_KEYS.includes(key as keyof P.BillingSettings)) continue
      await this.m.Setting.upsert({ key, value, updatedBy: actor, updatedAt: this.now() }, { transaction: toTx(tx) })
    }
  }

  /* -------------------------------------------------------- owners & stores */
  async findOwnerByIdentity (issuer: string, subject: string, tx?: P.Tx): Promise<P.OwnerRecord | null> {
    const r = await this.m.Owner.findOne({ attributes: attrs('owner'), where: { identityIssuer: issuer, identitySubject: subject }, ...lockOpt(tx) })
    return r === null ? null : g(r) as P.OwnerRecord
  }

  async createOwner (o: Omit<P.OwnerRecord, 'id'>, tx: P.Tx): Promise<P.OwnerRecord> {
    const r = await this.m.Owner.create({ ...o, createdAt: this.now(), updatedAt: this.now() }, { transaction: toTx(tx) })
    const x = g(r)
    return { id: x.id, identityIssuer: x.identityIssuer, identitySubject: x.identitySubject, email: x.email }
  }

  async updateOwnerEmail (ownerId: string, email: string | null, tx: P.Tx): Promise<void> {
    await this.m.Owner.update({ email, updatedAt: this.now() }, { where: { id: ownerId }, transaction: toTx(tx) })
  }

  async findStore (storeId: string, tx?: P.Tx, lock?: boolean): Promise<P.StoreRecord | null> {
    if (!/^[0-9a-f-]{36}$/i.test(storeId)) return null
    const r = await this.m.Store.findOne({ attributes: attrs('store'), where: { id: storeId }, ...lockOpt(tx, lock) })
    return r === null ? null : mapStore(r)
  }

  async findStoreByLocalId (ownerId: string, product: Product, localStoreId: string, tx?: P.Tx): Promise<P.StoreRecord | null> {
    const r = await this.m.Store.findOne({ attributes: attrs('store'), where: { ownerId, product, localStoreId }, ...lockOpt(tx) })
    return r === null ? null : mapStore(r)
  }

  async listStoresByOwner (ownerId: string): Promise<P.StoreRecord[]> {
    const rows = await this.m.Store.findAll({ attributes: attrs('store'), where: { ownerId }, order: [['createdAt', 'ASC']], limit: 500 })
    return rows.map(mapStore)
  }

  async createStore (s: { ownerId: string, product: Product, localStoreId: string, name: string }, tx: P.Tx): Promise<P.StoreRecord> {
    const r = await this.m.Store.create({ ...s, adminHold: false, entitlementSeq: 0, createdAt: this.now(), updatedAt: this.now() }, { transaction: toTx(tx) })
    return mapStore(r)
  }

  async setAdminHold (storeId: string, hold: boolean, reason: string | null, tx: P.Tx): Promise<void> {
    await this.m.Store.update({ adminHold: hold, adminHoldReason: reason, updatedAt: this.now() }, { where: { id: storeId }, transaction: toTx(tx) })
  }

  async setEnforcementMode (storeId: string, mode: EnforcementMode | null, tx: P.Tx): Promise<void> {
    await this.m.Store.update({ enforcementMode: mode, updatedAt: this.now() }, { where: { id: storeId }, transaction: toTx(tx) })
  }

  async bumpEntitlementSeq (storeId: string, tx: P.Tx): Promise<number> {
    await this.m.Store.increment('entitlementSeq', { by: 1, where: { id: storeId }, transaction: toTx(tx) })
    const r = await this.m.Store.findOne({ attributes: ['entitlementSeq'], where: { id: storeId }, transaction: toTx(tx) })
    return r === null ? 0 : num(g(r).entitlementSeq)
  }

  /* -------------------------------------------------------- installations */
  async findInstallation (installationId: string, tx?: P.Tx, lock?: boolean): Promise<P.InstallationRecord | null> {
    const r = await this.m.Installation.findOne({ attributes: attrs('installation'), where: { installationId }, ...lockOpt(tx, lock) })
    return r === null ? null : mapInstallation(r)
  }

  async countActiveInstallations (storeId: string, tx: P.Tx): Promise<number> {
    return await this.m.Installation.count({ where: { storeId, status: 'ACTIVE' }, transaction: toTx(tx) })
  }

  async listInstallations (storeId: string): Promise<P.InstallationRecord[]> {
    return (await this.m.Installation.findAll({ attributes: attrs('installation'), where: { storeId }, order: [['enrolledAt', 'ASC']], limit: 500 })).map(mapInstallation)
  }

  async upsertInstallation (i: { installationId: string, storeId: string, publicKeyPem: string }, tx: P.Tx): Promise<P.InstallationRecord> {
    const existing = await this.m.Installation.findOne({ attributes: ['id'], where: { installationId: i.installationId }, transaction: toTx(tx) })
    if (existing !== null) {
      await this.m.Installation.update({ storeId: i.storeId, publicKeyPem: i.publicKeyPem, status: 'ACTIVE', revokedAt: null, enrolledAt: this.now() }, { where: { installationId: i.installationId }, transaction: toTx(tx) })
    } else {
      await this.m.Installation.create({ ...i, status: 'ACTIVE', enrolledAt: this.now() }, { transaction: toTx(tx) })
    }
    const r = await this.findInstallation(i.installationId, tx)
    if (r === null) throw new Error('installation not persisted')
    return r
  }

  async revokeInstallation (installationId: string, at: Date, tx: P.Tx): Promise<void> {
    await this.m.Installation.update({ status: 'REVOKED', revokedAt: at }, { where: { installationId }, transaction: toTx(tx) })
  }

  async touchInstallation (installationId: string, at: Date): Promise<void> {
    await this.m.Installation.update({ lastSeenAt: at }, { where: { installationId } })
  }

  async consumeTokenId (jti: string, expiresAt: Date): Promise<boolean> {
    try {
      await this.m.UsedToken.create({ jti: jti.slice(0, 200), expiresAt })
      return true
    } catch (e) {
      if (e instanceof UniqueConstraintError) return false
      throw e
    }
  }

  /* -------------------------------------------------------- catalog */
  async findPlan (planId: string, tx?: P.Tx): Promise<P.PlanRecord | null> {
    if (!/^[0-9a-f-]{36}$/i.test(planId)) return null
    const r = await this.m.Plan.findOne({ attributes: attrs('plan'), where: { id: planId }, ...lockOpt(tx) })
    return r === null ? null : mapPlan(r)
  }

  async findPlanByCode (code: string, tx?: P.Tx): Promise<P.PlanRecord | null> {
    const r = await this.m.Plan.findOne({ attributes: attrs('plan'), where: { code }, ...lockOpt(tx) })
    return r === null ? null : mapPlan(r)
  }

  async createPlan (p: Omit<P.PlanRecord, 'id'>, tx: P.Tx): Promise<P.PlanRecord> {
    return mapPlan(await this.m.Plan.create({ ...p, createdAt: this.now(), updatedAt: this.now() }, { transaction: toTx(tx) }))
  }

  async findPrice (priceId: string, tx?: P.Tx): Promise<P.PriceRecord | null> {
    if (!/^[0-9a-f-]{36}$/i.test(priceId)) return null
    const r = await this.m.Price.findOne({ attributes: attrs('price'), where: { id: priceId }, ...lockOpt(tx) })
    return r === null ? null : mapPrice(r)
  }

  async listPublishedPrices (product: Product): Promise<Array<{ plan: P.PlanRecord, price: P.PriceRecord }>> {
    const plans = (await this.m.Plan.findAll({ attributes: attrs('plan'), where: { product, status: 'ACTIVE' }, limit: 500 })).map(mapPlan)
    const planIds = plans.map(p => p.id)
    const prices = planIds.length === 0 ? [] : (await this.m.Price.findAll({ attributes: attrs('price'), where: { status: 'PUBLISHED', planId: planIds }, order: [['amountCents', 'ASC']], limit: 500 })).map(mapPrice)
    const byId = new Map(plans.map(p => [p.id, p]))
    return prices.flatMap(price => { const plan = byId.get(price.planId); return plan === undefined ? [] : [{ plan, price }] })
  }

  async nextPriceVersion (planId: string, interval: BillingInterval, tx: P.Tx): Promise<number> {
    const max = await this.m.Price.max('version', { where: { planId, intervalUnit: interval.unit, intervalCount: interval.count }, transaction: toTx(tx) })
    return (typeof max === 'number' ? max : 0) + 1
  }

  async createPrice (p: Omit<P.PriceRecord, 'id' | 'publishedAt'>, tx: P.Tx): Promise<P.PriceRecord> {
    const r = await this.m.Price.create({ planId: p.planId, code: p.code, version: p.version, intervalUnit: p.interval.unit, intervalCount: p.interval.count, amountCents: p.amountCents, currency: p.currency, graceDays: p.graceDays, label: p.label, status: p.status, createdAt: this.now() }, { transaction: toTx(tx) })
    return mapPrice(r)
  }

  async setPriceStatus (priceId: string, status: P.PriceRecord['status'], at: Date, tx: P.Tx): Promise<void> {
    await this.m.Price.update({ status, ...(status === 'PUBLISHED' ? { publishedAt: at } : {}), ...(status === 'RETIRED' ? { retiredAt: at } : {}) }, { where: { id: priceId }, transaction: toTx(tx) })
  }

  /* -------------------------------------------------------- trials & subscriptions */
  async findTrial (storeId: string, tx?: P.Tx): Promise<Trial | null> {
    const r = await this.m.Trial.findOne({ attributes: attrs('trial'), where: { storeId }, ...lockOpt(tx) })
    return r === null ? null : mapTrial(r)
  }

  async insertTrialIfAbsent (t: Trial & { installationId: string }, tx: P.Tx): Promise<{ trial: Trial, created: boolean }> {
    const existing = await this.findTrial(t.storeId, tx)
    if (existing !== null) return { trial: existing, created: false }
    await this.m.Trial.create({ storeId: t.storeId, startedAt: t.startedAt, endsAt: t.endsAt, activatedByInstallation: t.installationId, createdAt: this.now() }, { transaction: toTx(tx) })
    return { trial: { storeId: t.storeId, startedAt: t.startedAt, endsAt: t.endsAt }, created: true }
  }

  async findSubscriptionByStore (storeId: string, tx?: P.Tx, lock?: boolean): Promise<SubscriptionState | null> {
    const r = await this.m.Subscription.findOne({ attributes: attrs('sub'), where: { storeId }, ...lockOpt(tx, lock) })
    return r === null ? null : mapSub(r)
  }

  async findSubscription (id: string, tx?: P.Tx, lock?: boolean): Promise<SubscriptionState | null> {
    const r = await this.m.Subscription.findOne({ attributes: attrs('sub'), where: { id }, ...lockOpt(tx, lock) })
    return r === null ? null : mapSub(r)
  }

  async createSubscription (storeId: string, status: SubscriptionStatus, graceDays: number, tx: P.Tx): Promise<SubscriptionState> {
    const r = await this.m.Subscription.create({ storeId, status, graceDays, periodsSinceAnchor: 0, paidSeq: 0, cancelAtPeriodEnd: false, reversed: false, version: 0, createdAt: this.now(), updatedAt: this.now() }, { transaction: toTx(tx) })
    return mapSub(r)
  }

  async saveSubscription (s: SubscriptionState, tx: P.Tx): Promise<SubscriptionState> {
    const [count] = await this.m.Subscription.update({
      status: s.status,
      currentPriceId: s.currentPriceId,
      anchorAt: s.anchorAt,
      anchorIntervalUnit: s.anchorInterval?.unit ?? null,
      anchorIntervalCount: s.anchorInterval?.count ?? null,
      periodsSinceAnchor: s.periodsSinceAnchor,
      coverageEndsAt: s.coverageEndsAt,
      graceDays: s.graceDays,
      paidSeq: s.paidSeq,
      cancelAtPeriodEnd: s.cancelAtPeriodEnd,
      reversed: s.reversed,
      version: s.version + 1,
      updatedAt: this.now()
    }, { where: { id: s.id, version: s.version }, transaction: toTx(tx) })
    if (count !== 1) throw new DomainError('CONCURRENT_MODIFICATION', 'subscription was modified concurrently')
    return { ...s, version: s.version + 1 }
  }

  async findPendingChange (subscriptionId: string, tx?: P.Tx): Promise<P.ScheduledChangeRecord | null> {
    const r = await this.m.ScheduledChange.findOne({ attributes: attrs('change'), where: { subscriptionId, status: 'PENDING' }, ...lockOpt(tx) })
    return r === null ? null : mapChange(r)
  }

  async createScheduledChange (c: Omit<P.ScheduledChangeRecord, 'id' | 'status'>, tx: P.Tx): Promise<P.ScheduledChangeRecord> {
    return mapChange(await this.m.ScheduledChange.create({ ...c, status: 'PENDING', createdAt: this.now(), updatedAt: this.now() }, { transaction: toTx(tx) }))
  }

  async setScheduledChangeStatus (id: string, status: P.ScheduledChangeRecord['status'], tx: P.Tx): Promise<void> {
    await this.m.ScheduledChange.update({ status, updatedAt: this.now() }, { where: { id }, transaction: toTx(tx) })
  }

  /* -------------------------------------------------------- obligations & attempts */
  async findOpenObligation (subscriptionId: string, tx?: P.Tx, lock?: boolean): Promise<P.ObligationRecord | null> {
    const r = await this.m.Obligation.findOne({ attributes: attrs('obligation'), where: { subscriptionId, status: 'OPEN' }, ...lockOpt(tx, lock) })
    return r === null ? null : mapObligation(r)
  }

  async findObligation (id: string, tx?: P.Tx, lock?: boolean): Promise<P.ObligationRecord | null> {
    const r = await this.m.Obligation.findOne({ attributes: attrs('obligation'), where: { id }, ...lockOpt(tx, lock) })
    return r === null ? null : mapObligation(r)
  }

  async createObligation (o: Omit<P.ObligationRecord, 'id' | 'status' | 'periodStartAt' | 'periodEndAt' | 'paidAt' | 'createdAt'>, tx: P.Tx): Promise<P.ObligationRecord> {
    return mapObligation(await this.m.Obligation.create({ ...o, status: 'OPEN', createdAt: this.now(), updatedAt: this.now() }, { transaction: toTx(tx) }))
  }

  async markObligation (id: string, patch: Partial<Pick<P.ObligationRecord, 'status' | 'periodStartAt' | 'periodEndAt' | 'paidAt'>> & { voidReason?: string }, tx: P.Tx): Promise<void> {
    await this.m.Obligation.update({ ...patch, updatedAt: this.now() }, { where: { id }, transaction: toTx(tx) })
  }

  async createAttempt (a: Omit<P.AttemptRecord, 'id' | 'createdAt' | 'lastProviderTxId'>, tx: P.Tx): Promise<P.AttemptRecord> {
    return mapAttempt(await this.m.Attempt.create({ ...a, createdAt: this.now(), updatedAt: this.now() }, { transaction: toTx(tx) }))
  }

  async findAttempt (id: string, tx?: P.Tx, lock?: boolean): Promise<P.AttemptRecord | null> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return null
    const r = await this.m.Attempt.findOne({ attributes: attrs('attempt'), where: { id }, ...lockOpt(tx, lock) })
    return r === null ? null : mapAttempt(r)
  }

  async findAttemptByReference (provider: string, reference: string, tx?: P.Tx, lock?: boolean): Promise<P.AttemptRecord | null> {
    const r = await this.m.Attempt.findOne({ attributes: attrs('attempt'), where: { provider, reference }, ...lockOpt(tx, lock) })
    return r === null ? null : mapAttempt(r)
  }

  async listAttempts (obligationId: string, tx?: P.Tx): Promise<P.AttemptRecord[]> {
    return (await this.m.Attempt.findAll({ attributes: attrs('attempt'), where: { obligationId }, order: [['createdAt', 'ASC']], ...lockOpt(tx) })).map(mapAttempt)
  }

  async listPeriodAttempts (subscriptionId: string, seq: number, tx?: P.Tx): Promise<P.AttemptRecord[]> {
    const obligations = await this.m.Obligation.findAll({ attributes: ['id'], where: { subscriptionId, seq }, ...lockOpt(tx) })
    if (obligations.length === 0) return []
    const obligationId = { [Op.in]: obligations.map(o => g(o).id) }
    return (await this.m.Attempt.findAll({ attributes: attrs('attempt'), where: { obligationId }, order: [['createdAt', 'ASC']], ...lockOpt(tx) })).map(mapAttempt)
  }

  async updateAttempt (id: string, patch: Partial<Pick<P.AttemptRecord, 'status' | 'lastProviderTxId' | 'nextReconcileAt'>>, tx: P.Tx): Promise<void> {
    await this.m.Attempt.update({ ...patch, updatedAt: this.now() }, { where: { id }, transaction: toTx(tx) })
  }

  /* -------------------------------------------------------- provider transactions & applications */
  async findProviderTx (provider: string, providerTxId: string, tx?: P.Tx, lock?: boolean): Promise<P.ProviderTxRecord | null> {
    const r = await this.m.ProviderTx.findOne({ attributes: attrs('ptx'), where: { provider, providerTxId }, ...lockOpt(tx, lock) })
    return r === null ? null : mapPtx(r)
  }

  async findProviderTxById (id: string, tx?: P.Tx, lock?: boolean): Promise<P.ProviderTxRecord | null> {
    const r = await this.m.ProviderTx.findOne({ attributes: attrs('ptx'), where: { id }, ...lockOpt(tx, lock) })
    return r === null ? null : mapPtx(r)
  }

  async listProviderTxs (provider: string, reference: string, tx?: P.Tx): Promise<P.ProviderTxRecord[]> {
    return (await this.m.ProviderTx.findAll({ attributes: attrs('ptx'), where: { provider, reference }, order: [['createdAt', 'ASC']], ...lockOpt(tx) })).map(mapPtx)
  }

  async insertProviderTx (t: Omit<P.ProviderTxRecord, 'id'>, tx: P.Tx): Promise<P.ProviderTxRecord> {
    return mapPtx(await this.m.ProviderTx.create({ ...t, createdAt: this.now(), updatedAt: this.now() }, { transaction: toTx(tx) }))
  }

  async updateProviderTx (id: string, patch: Partial<Pick<P.ProviderTxRecord, 'status' | 'finalizedAt' | 'paymentMethodType'>>, tx: P.Tx): Promise<void> {
    await this.m.ProviderTx.update({ ...patch, updatedAt: this.now() }, { where: { id }, transaction: toTx(tx) })
  }

  async findApplicationByObligation (obligationId: string, tx?: P.Tx): Promise<P.ApplicationRecord | null> {
    const r = await this.m.Application.findOne({ attributes: attrs('application'), where: { obligationId }, ...lockOpt(tx) })
    return r === null ? null : mapApplication(r)
  }

  async findApplicationByProviderTx (providerTransactionId: string, tx?: P.Tx): Promise<P.ApplicationRecord | null> {
    const r = await this.m.Application.findOne({ attributes: attrs('application'), where: { providerTransactionId }, ...lockOpt(tx) })
    return r === null ? null : mapApplication(r)
  }

  async createApplication (a: Omit<P.ApplicationRecord, 'id' | 'reversedAt'>, tx: P.Tx): Promise<P.ApplicationRecord> {
    return mapApplication(await this.m.Application.create({ ...a }, { transaction: toTx(tx) }))
  }

  async markApplicationReversed (id: string, at: Date, tx: P.Tx): Promise<void> {
    await this.m.Application.update({ reversedAt: at }, { where: { id }, transaction: toTx(tx) })
  }

  async createReceipt (r: Omit<P.ReceiptRecord, 'id' | 'receiptNumber'>, tx: P.Tx): Promise<P.ReceiptRecord> {
    const created = await this.m.Receipt.create({ ...r }, { transaction: toTx(tx) })
    const row = await this.m.Receipt.findOne({ attributes: attrs('receipt'), where: { id: g(created).id }, transaction: toTx(tx) })
    if (row === null) throw new Error('receipt not persisted')
    return mapReceipt(row)
  }

  async listReceipts (storeId: string): Promise<P.ReceiptRecord[]> {
    return (await this.m.Receipt.findAll({ attributes: attrs('receipt'), where: { storeId }, order: [['issuedAt', 'DESC']], limit: 200 })).map(mapReceipt)
  }

  async recordIncident (i: P.NewIncident, tx: P.Tx): Promise<boolean> {
    const exists = await this.m.Incident.findOne({ attributes: ['id'], where: { kind: i.kind, providerTransactionId: i.providerTransactionId }, transaction: toTx(tx) })
    if (exists !== null) return false
    try {
      await this.m.Incident.create({ ...i, amountCents: i.amountCents ?? null, currency: i.currency ?? null, status: 'OPEN', createdAt: this.now() }, { transaction: toTx(tx) })
    } catch (e) {
      if (e instanceof UniqueConstraintError) return false
      throw e
    }
    return true
  }

  async findTransactionIncident (providerTransactionId: string, kinds: readonly P.IncidentKind[], tx?: P.Tx): Promise<P.IncidentRecord | null> {
    const r = await this.m.Incident.findOne({ attributes: attrs('incident'), where: { kind: { [Op.in]: [...kinds] }, providerTransactionId }, order: [['createdAt', 'ASC']], ...lockOpt(tx) })
    return r === null ? null : mapIncident(r)
  }

  async findIncident (id: string, tx?: P.Tx, lock?: boolean): Promise<P.IncidentRecord | null> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return null
    const r = await this.m.Incident.findOne({ attributes: attrs('incident'), where: { id }, ...lockOpt(tx, lock) })
    return r === null ? null : mapIncident(r)
  }

  async listIncidents (f: { status?: P.IncidentRecord['status'], storeId?: string, limit: number }): Promise<P.IncidentRecord[]> {
    const where: Record<string, unknown> = {}
    if (f.status !== undefined) where.status = f.status
    if (f.storeId !== undefined) where.storeId = f.storeId
    const rows = await this.m.Incident.findAll({ attributes: attrs('incident'), where, order: [['createdAt', 'ASC']], limit: f.limit })
    return rows.map(mapIncident)
  }

  async resolveIncident (id: string, r: { resolution: P.IncidentResolution, resolvedBy: string, note: string, creditedApplicationId: string | null, at: Date }, tx: P.Tx): Promise<void> {
    await this.m.Incident.update({ status: 'RESOLVED', resolution: r.resolution, resolvedBy: r.resolvedBy, resolutionNote: r.note, creditedApplicationId: r.creditedApplicationId, resolvedAt: r.at }, { where: { id, status: 'OPEN' }, transaction: toTx(tx) })
  }

  async listApplications (subscriptionId: string, tx?: P.Tx): Promise<P.ApplicationRecord[]> {
    const rows = await this.m.Application.findAll({ attributes: attrs('application'), where: { subscriptionId }, order: [['periodStartAt', 'ASC']], ...lockOpt(tx) })
    return rows.map(mapApplication)
  }

  async rescheduleChange (id: string, effectiveAt: Date, tx: P.Tx): Promise<void> {
    await this.m.ScheduledChange.update({ effectiveAt, updatedAt: this.now() }, { where: { id, status: 'PENDING' }, transaction: toTx(tx) })
  }

  async createRefundRequest (r: { providerTransactionId: string, amountCents: number, currency: string, reason: string }, tx: P.Tx): Promise<void> {
    const exists = await this.m.Refund.findOne({ attributes: ['id'], where: { providerTransactionId: r.providerTransactionId }, transaction: toTx(tx) })
    if (exists !== null) return
    await this.m.Refund.create({ ...r, status: 'REQUESTED', createdAt: this.now(), updatedAt: this.now() }, { transaction: toTx(tx) })
  }

  /* -------------------------------------------------------- inbox */
  async insertInboxEvent (e: { provider: string, eventKey: string, eventType: string, providerTxId: string | null, payload: Record<string, unknown> }): Promise<P.InboxEvent | null> {
    try {
      const r = await this.m.ProviderEvent.create({ ...e, receivedAt: this.now(), attempts: 0 })
      const x = g(r)
      return { id: x.id, provider: x.provider, eventKey: x.eventKey, providerTxId: x.providerTxId, payload: x.payload, attempts: 0, processedAt: null }
    } catch (err) {
      if (err instanceof UniqueConstraintError) return null
      throw err
    }
  }

  async findInboxEvent (id: string, tx?: P.Tx): Promise<P.InboxEvent | null> {
    const r = await this.m.ProviderEvent.findOne({ attributes: attrs('event'), where: { id }, ...lockOpt(tx) })
    if (r === null) return null
    const x = g(r)
    return { id: x.id, provider: x.provider, eventKey: x.eventKey, providerTxId: x.providerTxId, payload: x.payload, attempts: x.attempts, processedAt: date(x.processedAt) }
  }

  async markInboxEvent (id: string, patch: { processedAt?: Date, error?: string }, tx?: P.Tx): Promise<void> {
    await this.m.ProviderEvent.update({
      ...(patch.processedAt !== undefined ? { processedAt: patch.processedAt } : {}),
      ...(patch.error !== undefined ? { lastError: patch.error, attempts: this.sequelize.literal('attempts + 1') } : {})
    }, { where: { id }, ...lockOpt(tx) })
  }

  /* -------------------------------------------------------- tasks & outbox */
  async scheduleTask (t: { kind: P.TaskKind, subjectId: string, runAt: Date, payload?: Record<string, unknown> }, tx?: P.Tx): Promise<void> {
    const where = { kind: t.kind, subjectId: t.subjectId, runAt: t.runAt }
    // Revive a cancelled task with the same natural key, otherwise insert (ON CONFLICT DO NOTHING).
    const [revived] = await this.m.DueTask.update({ doneAt: null, failedAt: null, attempts: 0, lockedUntil: null, lastError: null, payload: t.payload ?? {} }, { where, ...lockOpt(tx) })
    if (revived > 0) return
    await this.m.DueTask.bulkCreate([{ ...where, payload: t.payload ?? {}, attempts: 0, createdAt: this.now() }], { ignoreDuplicates: true, ...lockOpt(tx) })
  }

  async cancelTasks (kind: P.TaskKind, subjectId: string, tx: P.Tx): Promise<void> {
    await this.m.DueTask.update({ doneAt: this.now(), lastError: 'canceled' }, { where: { kind, subjectId, doneAt: null, failedAt: null, runAt: { [Op.gt]: this.now() } }, transaction: toTx(tx) })
  }

  async claimDueTasks (now: Date, limit: number, leaseSeconds: number): Promise<P.DueTask[]> {
    return await this.sequelize.transaction(async t => {
      // FOR UPDATE SKIP LOCKED: concurrent workers never claim the same row.
      const rows = await this.m.DueTask.findAll({
        attributes: attrs('task'),
        where: { doneAt: null, failedAt: null, runAt: { [Op.lte]: now }, [Op.or]: [{ lockedUntil: null }, { lockedUntil: { [Op.lt]: now } }] },
        order: [['runAt', 'ASC'], ['id', 'ASC']],
        limit,
        lock: Transaction.LOCK.UPDATE,
        skipLocked: true,
        transaction: t
      })
      if (rows.length === 0) return []
      const ids = rows.map(r => g(r).id)
      await this.m.DueTask.update({ lockedUntil: new Date(now.getTime() + leaseSeconds * 1000) }, { where: { id: ids }, transaction: t })
      return rows.map(r => { const x = g(r); return { id: String(x.id), kind: x.kind, subjectId: x.subjectId, runAt: toDate(x.runAt), attempts: x.attempts, payload: x.payload ?? {} } })
    })
  }

  async nextPendingAt (): Promise<Date | null> {
    const [task, event] = await Promise.all([
      this.m.DueTask.findOne({ attributes: ['runAt'], where: { doneAt: null, failedAt: null }, order: [['runAt', 'ASC']] }),
      this.m.DomainEvent.findOne({ attributes: ['availableAt'], where: { dispatchedAt: null }, order: [['availableAt', 'ASC']] })
    ])
    const dates = [task === null ? null : toDate(g(task).runAt), event === null ? null : toDate(g(event).availableAt)].filter((d): d is Date => d !== null)
    return dates.length === 0 ? null : new Date(Math.min(...dates.map(d => d.getTime())))
  }

  async completeTask (id: string): Promise<void> {
    // Only complete if it was not cancelled/revived meanwhile with a different schedule.
    await this.m.DueTask.update({ doneAt: this.now(), lockedUntil: null }, { where: { id, doneAt: null } })
  }

  async failTask (id: string, error: string, retryAt: Date | null): Promise<void> {
    const r = await this.m.DueTask.findOne({ attributes: ['id', 'kind', 'subjectId'], where: { id } })
    if (r === null) return
    const base = { attempts: this.sequelize.literal('attempts + 1'), lastError: error, lockedUntil: null }
    if (retryAt === null) {
      await this.m.DueTask.update({ ...base, failedAt: this.now() }, { where: { id } })
      return
    }
    try {
      await this.m.DueTask.update({ ...base, runAt: retryAt }, { where: { id } })
    } catch (e) {
      if (!(e instanceof UniqueConstraintError)) throw e
      await this.m.DueTask.update({ ...base, runAt: new Date(retryAt.getTime() + 1) }, { where: { id } })
    }
  }

  async appendOutbox (e: { type: string, aggregateId: string, payload: Record<string, unknown> }, tx: P.Tx): Promise<void> {
    await this.m.DomainEvent.create({ ...e, occurredAt: this.now(), availableAt: this.now(), attempts: 0 }, { transaction: toTx(tx) })
  }

  async claimOutbox (limit: number, leaseSeconds: number): Promise<P.OutboxEvent[]> {
    const now = this.now()
    return await this.sequelize.transaction(async t => {
      const rows = await this.m.DomainEvent.findAll({
        attributes: attrs('outbox'),
        where: { dispatchedAt: null, availableAt: { [Op.lte]: now }, [Op.or]: [{ lockedUntil: null }, { lockedUntil: { [Op.lt]: now } }] },
        order: [['id', 'ASC']],
        limit,
        lock: Transaction.LOCK.UPDATE,
        skipLocked: true,
        transaction: t
      })
      if (rows.length === 0) return []
      await this.m.DomainEvent.update({ lockedUntil: new Date(now.getTime() + leaseSeconds * 1000) }, { where: { id: rows.map(r => g(r).id) }, transaction: t })
      return rows.map(r => { const x = g(r); return { id: String(x.id), type: x.type, aggregateId: x.aggregateId, payload: x.payload, attempts: x.attempts } })
    })
  }

  async completeOutbox (id: string): Promise<void> {
    await this.m.DomainEvent.update({ dispatchedAt: this.now(), lockedUntil: null }, { where: { id } })
  }

  async failOutbox (id: string, error: string, retryAt: Date): Promise<void> {
    await this.m.DomainEvent.update({ attempts: this.sequelize.literal('attempts + 1'), lastError: error, lockedUntil: null, availableAt: retryAt }, { where: { id } })
  }

  /* -------------------------------------------------------- idempotency & audit */
  async beginIdempotent (actor: string, key: string, requestHash: string): Promise<{ fresh: true } | { fresh: false, record: P.IdempotencyRecord }> {
    try {
      await this.m.Idempotency.create({ actor, key, requestHash, state: 'IN_PROGRESS', createdAt: this.now() })
      return { fresh: true }
    } catch (e) {
      if (!(e instanceof UniqueConstraintError)) throw e
      const r = await this.m.Idempotency.findOne({ attributes: attrs('idem'), where: { actor, key } })
      if (r === null) return await this.beginIdempotent(actor, key, requestHash)
      const x = g(r)
      return { fresh: false, record: { requestHash: x.requestHash, state: x.state, statusCode: x.statusCode, responseBody: x.responseBody } }
    }
  }

  async completeIdempotent (actor: string, key: string, statusCode: number, body: unknown): Promise<void> {
    await this.m.Idempotency.update({ state: 'DONE', statusCode, responseBody: body as object }, { where: { actor, key } })
  }

  async releaseIdempotent (actor: string, key: string): Promise<void> {
    await this.m.Idempotency.destroy({ where: { actor, key, state: 'IN_PROGRESS' } })
  }

  async audit (e: P.AuditEntry, tx?: P.Tx): Promise<void> {
    await this.m.Audit.create({ ...e, data: e.data ?? {}, at: this.now() }, { ...lockOpt(tx) })
  }

  async upsertInvoice (i: { applicationId: string, status: P.ElectronicInvoiceRecord['status'], provider: string | null, externalId: string | null, lastError: string | null }): Promise<void> {
    const exists = await this.m.Invoice.findOne({ attributes: ['id'], where: { applicationId: i.applicationId } })
    if (exists !== null) await this.m.Invoice.update({ ...i, updatedAt: this.now() }, { where: { applicationId: i.applicationId } })
    else await this.m.Invoice.create({ ...i, createdAt: this.now(), updatedAt: this.now() })
  }

  /* -------------------------------------------------------- manual provider */
  async insertManualConfirmation (c: { reference: string, providerTxId: string, amountCents: number, currency: string, status: ProviderTxStatus, confirmedBy: string, confirmedAt: Date }): Promise<void> {
    await this.m.ManualConfirmation.create(c)
  }

  async findManualConfirmation (providerTxId: string): Promise<{ reference: string, providerTxId: string, amountCents: number, currency: string, status: ProviderTxStatus, confirmedAt: Date } | null> {
    const r = await this.m.ManualConfirmation.findOne({ attributes: attrs('manual'), where: { providerTxId } })
    if (r === null) return null
    const x = g(r)
    return { reference: x.reference, providerTxId: x.providerTxId, amountCents: num(x.amountCents), currency: x.currency, status: x.status, confirmedAt: toDate(x.confirmedAt) }
  }

  /** Housekeeping: expired one-use token ids and old idempotency records. */
  async purgeExpired (now: Date): Promise<void> {
    await this.m.UsedToken.destroy({ where: { expiresAt: { [Op.lt]: now } } })
    await this.m.Idempotency.destroy({ where: { createdAt: { [Op.lt]: new Date(now.getTime() - 48 * 3600_000) } } })
  }
}
