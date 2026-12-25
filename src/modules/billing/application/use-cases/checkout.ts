import { randomBytes } from 'node:crypto'
import { addSeconds } from '../../domain/calendar'
import { DomainError } from '../../domain/errors'
import { isAttemptOpen, isAwaitingProviderResult, isLinkClosing, mayBeRetried } from '../../domain/payment'
import { planPaidPeriod, type PriceSnapshot } from '../../domain/subscription'
import { type BillingDeps } from '../context'
import { type AttemptRecord, type ObligationRecord, type PriceRecord, type Tx } from '../ports/repositories'
import { type CheckoutSession } from '../ports/services'
import { type PaymentProcessor } from './payments'

export interface CheckoutResult {
  attemptId: string
  obligationId: string
  provider: string
  status: AttemptRecord['status']
  amountCents: number
  currency: string
  price: { priceId: string, label: string, interval: PriceSnapshot['interval'] }
  /** Expected period if the payment were approved now (final period is fixed with the verified approval instant). */
  expectedPeriod: { start: string, end: string }
  checkout: CheckoutSession
  expiresAt: string
}

export class CheckoutService {
  constructor (private readonly d: BillingDeps, private readonly payments: PaymentProcessor) {}

  private async snapshot (price: PriceRecord, defaultGrace: number, tx: Tx): Promise<PriceSnapshot> {
    const plan = await this.d.repo.findPlan(price.planId, tx)
    if (plan === null || plan.status !== 'ACTIVE') throw new DomainError('PRICE_NOT_AVAILABLE', 'plan not available')
    return {
      priceId: price.id,
      planId: plan.id,
      planCode: plan.code,
      interval: price.interval,
      amountCents: price.amountCents,
      currency: price.currency,
      graceDays: price.graceDays ?? defaultGrace,
      label: price.label,
      entitlements: plan.entitlements
    }
  }

  /**
   * Opens (or reuses) the single obligation for the next period and creates a payment attempt.
   * The amount always comes from the server-side price snapshot. If the signature cannot be built
   * the whole transaction is rolled back and nothing is charged.
   */
  async startCheckout (ownerId: string, storeId: string, input: { priceId?: string, provider?: string }): Promise<CheckoutResult> {
    const providerName = input.provider ?? this.d.config.defaultProvider
    const provider = this.d.providers.get(providerName)
    if (!provider.capabilities.checkout) throw new DomainError('PROVIDER_NOT_AVAILABLE', 'provider does not support checkout')
    const askedAt = this.d.clock.now()
    const earlier = await this.settleEarlier(ownerId, storeId)
    const now = this.d.clock.now()

    return await this.d.uow.run(async tx => {
      const store = await this.d.repo.findStore(storeId, tx, true)
      if (store === null || store.ownerId !== ownerId) throw new DomainError('STORE_NOT_FOUND', 'store not found')
      const settings = await this.d.repo.getSettings(tx)
      const sub = await this.d.repo.findSubscriptionByStore(storeId, tx, true) ??
        await this.d.repo.createSubscription(storeId, 'NONE', settings.defaultGraceDays, tx)
      // A payment was credited since this request began: paying again would buy the following period unknowingly.
      if (sub.paidSeq > earlier.paidSeq) throw new DomainError('PAYMENT_ALREADY_APPROVED', 'an earlier payment was just confirmed')

      const pending = await this.d.repo.findPendingChange(sub.id, tx)
      const priceId = input.priceId ?? pending?.newPriceId ?? sub.currentPriceId
      if (priceId == null) throw new DomainError('VALIDATION', 'priceId is required')
      const price = await this.d.repo.findPrice(priceId, tx)
      if (price === null || price.status !== 'PUBLISHED') throw new DomainError('PRICE_NOT_AVAILABLE', 'price not available')
      const pricePlan = await this.d.repo.findPlan(price.planId, tx)
      // A store only buys plans of its own product (a parking lot cannot pay for a POS plan).
      if (pricePlan === null || pricePlan.product !== store.product) throw new DomainError('PRICE_NOT_AVAILABLE', 'price not available for this store')
      if (!provider.capabilities.currencies.includes(price.currency)) throw new DomainError('CURRENCY_NOT_SUPPORTED', 'currency not supported by provider')

      // Uncertain outcome (a provider transaction exists but is not final), also on a link replaced by a price change:
      // reconcile before charging again.
      const period = await this.d.repo.listPeriodAttempts(sub.id, sub.paidSeq + 1, tx)
      if (period.some(a => isAwaitingProviderResult(a))) throw new DomainError('PAYMENT_IN_PROGRESS', 'a payment is being processed; wait for its result')

      let obligation: ObligationRecord | null = await this.d.repo.findOpenObligation(sub.id, tx, true)
      if (obligation !== null) {
        const attempts = await this.d.repo.listAttempts(obligation.id, tx)
        // Without a usable lookup, waiting for the grace period would not tell anything new.
        if (attempts.some(a => !earlier.unanswered.has(a.id) && isLinkClosing(a, now, askedAt))) throw new DomainError('PAYMENT_IN_PROGRESS', 'the previous link just ended; its result is being checked')
        const live = attempts.find(a => isAttemptOpen(a.status) && a.expiresAt.getTime() > now.getTime() && a.provider === providerName)
        if (obligation.priceId === price.id && live !== undefined) {
          return await this.result(live, obligation, sub, now, settings.timezone, tx)
        }
        // Replaced links can still be paid at the provider: their RECONCILE_ATTEMPT task keeps running until they end.
        for (const a of attempts) if (isAttemptOpen(a.status)) await this.d.repo.updateAttempt(a.id, { status: 'EXPIRED', nextReconcileAt: null }, tx)
        if (obligation.priceId !== price.id) {
          await this.d.repo.markObligation(obligation.id, { status: 'VOIDED', voidReason: 'PRICE_CHANGED' }, tx)
          obligation = null
        }
      }
      if (obligation === null) {
        const snap = await this.snapshot(price, settings.defaultGraceDays, tx)
        obligation = await this.d.repo.createObligation({ subscriptionId: sub.id, seq: sub.paidSeq + 1, priceId: price.id, priceSnapshot: snap, amountCents: snap.amountCents, currency: snap.currency }, tx)
      }

      const reference = `SUB-${obligation.seq}-${randomBytes(9).toString('base64url')}`
      const expiresAt = addSeconds(now, settings.checkoutExpirationMinutes * 60)
      const redirect = new URL(this.d.config.checkoutRedirectUrl)
      redirect.searchParams.set('store', storeId)
      const session = await provider.checkout.createCheckout({
        reference,
        amountCents: obligation.amountCents,
        currency: obligation.currency,
        expiresAt,
        redirectUrl: redirect.toString(),
        description: `${obligation.priceSnapshot.label} (${obligation.priceSnapshot.planCode})`
      })
      const attempt = await this.d.repo.createAttempt({
        obligationId: obligation.id,
        storeId,
        provider: providerName,
        reference,
        status: 'CREATED',
        amountCents: obligation.amountCents,
        currency: obligation.currency,
        expiresAt,
        checkout: { kind: session.kind, url: session.url, params: session.params, instructions: session.instructions ?? null },
        nextReconcileAt: addSeconds(now, 600)
      }, tx)
      await this.d.repo.scheduleTask({ kind: 'RECONCILE_ATTEMPT', subjectId: attempt.id, runAt: addSeconds(now, 600) }, tx)
      await this.d.repo.audit({ actorType: 'OWNER', actorId: ownerId, action: 'checkout.started', subjectType: 'store', subjectId: storeId, data: { attemptId: attempt.id, obligationId: obligation.id, amountCents: obligation.amountCents, provider: providerName } }, tx)
      return await this.result(attempt, obligation, sub, now, settings.timezone, tx)
    })
  }

  /**
   * Outside the transaction: provider calls never run while holding locks. `paidSeq` is the last paid period before
   * asking; `unanswered`, the attempts whose provider offers no usable lookup.
   */
  private async settleEarlier (ownerId: string, storeId: string): Promise<{ paidSeq: number, unanswered: Set<string> }> {
    const store = await this.d.repo.findStore(storeId)
    if (store === null || store.ownerId !== ownerId) throw new DomainError('STORE_NOT_FOUND', 'store not found')
    const sub = await this.d.repo.findSubscriptionByStore(storeId)
    if (sub === null) return { paidSeq: 0, unanswered: new Set() }
    return { paidSeq: sub.paidSeq, unanswered: await this.payments.settleEarlierAttempts(sub.id, sub.paidSeq + 1) }
  }

  private async result (attempt: AttemptRecord, obligation: ObligationRecord, sub: Parameters<typeof planPaidPeriod>[0]['sub'], now: Date, zone: string, tx: Tx): Promise<CheckoutResult> {
    const trial = await this.d.repo.findTrial(sub.storeId, tx)
    const expected = planPaidPeriod({ sub, trial, interval: obligation.priceSnapshot.interval, approvedAt: now, zone })
    const c = attempt.checkout as { kind: CheckoutSession['kind'], url: string | null, params: Record<string, string | number>, instructions: string | null }
    return {
      attemptId: attempt.id,
      obligationId: obligation.id,
      provider: attempt.provider,
      status: attempt.status,
      amountCents: obligation.amountCents,
      currency: obligation.currency,
      price: { priceId: obligation.priceId, label: obligation.priceSnapshot.label, interval: obligation.priceSnapshot.interval },
      expectedPeriod: { start: expected.periodStart.toISOString(), end: expected.periodEnd.toISOString() },
      checkout: { kind: c.kind, url: c.url, params: c.params, ...(c.instructions !== null ? { instructions: c.instructions } : {}) },
      expiresAt: attempt.expiresAt.toISOString()
    }
  }

  /**
   * Result page/polling. The browser return only informs: if it carries the provider transaction id,
   * the server verifies it with the provider (private credentials) before crediting anything.
   */
  /** `onlyStoreId` restricts store-bound owner sessions (portal links) to their store. */
  async getAttempt (ownerId: string, attemptId: string, providerTxId?: string, onlyStoreId: string | null = null): Promise<{ attemptId: string, status: AttemptRecord['status'], obligationStatus: string, storeId: string, coverageEndsAt: string | null, expiresAt: string }> {
    let attempt = await this.d.repo.findAttempt(attemptId)
    if (attempt === null || (onlyStoreId !== null && attempt.storeId !== onlyStoreId)) throw new DomainError('NOT_FOUND', 'attempt not found')
    const store = await this.d.repo.findStore(attempt.storeId)
    if (store === null || store.ownerId !== ownerId) throw new DomainError('NOT_FOUND', 'attempt not found')
    const canChange = isAttemptOpen(attempt.status) || mayBeRetried(attempt, this.d.clock.now())
    if (providerTxId !== undefined && providerTxId !== '' && canChange) {
      await this.payments.syncTransaction(attempt.provider, providerTxId, attempt.reference)
      attempt = await this.d.repo.findAttempt(attemptId) ?? attempt
    } else if (canChange) {
      await this.payments.refreshForBuyer(attemptId)
      attempt = await this.d.repo.findAttempt(attemptId) ?? attempt
    }
    const obligation = await this.d.repo.findObligation(attempt.obligationId)
    const sub = await this.d.repo.findSubscriptionByStore(attempt.storeId)
    return { attemptId, status: attempt.status, obligationStatus: obligation?.status ?? 'UNKNOWN', storeId: attempt.storeId, coverageEndsAt: sub?.coverageEndsAt?.toISOString() ?? null, expiresAt: attempt.expiresAt.toISOString() }
  }

  async listReceipts (storeId: string): ReturnType<BillingDeps['repo']['listReceipts']> {
    return await this.d.repo.listReceipts(storeId)
  }
}
