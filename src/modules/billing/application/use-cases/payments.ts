import { addSeconds } from '../../domain/calendar'
import { DomainError } from '../../domain/errors'
import { canTransitionTx, CHECKOUT_EXPIRY_GRACE_SECONDS, isAttemptOpen, isExpiredUnpaid, mayStillBePaid, mergeAttemptStatus } from '../../domain/payment'
import { planPaidPeriod, type SubscriptionState, withPaidPeriod, withReversedPeriod } from '../../domain/subscription'
import { type BillingDeps } from '../context'
import { type ApplicationRecord, type AttemptRecord, type IncidentKind, type ObligationRecord, type ProviderTxRecord, type Tx } from '../ports/repositories'
import { type ProviderTransaction, ProviderSignatureError, ProviderUnavailableError } from '../ports/services'
import { persistSubscription } from './subscriptions'

export type ApplyOutcome =
  | 'APPLIED' | 'ALREADY_APPLIED' | 'DUPLICATE_APPROVAL' | 'AMOUNT_MISMATCH' | 'UNAPPLIED'
  | 'ORPHAN' | 'REVERSED' | 'STATUS_UPDATED' | 'IGNORED_STALE'

export class WebhookRejectedError extends Error {}

const LOOKUP_INTERVAL_MS = 8_000
const RECONCILE_SOON_SECONDS = 120
const MAX_TRACKED_LOOKUPS = 5_000
const MAX_EARLIER_ATTEMPTS = 3
/** Money already handed over to an explicit decision. UNRESOLVED_ATTEMPT is not here: it only says that no result was known. */
const MONEY_INCIDENTS: readonly IncidentKind[] = ['DUPLICATE_APPROVAL', 'AMOUNT_MISMATCH', 'UNAPPLIED_PAYMENT', 'ORPHAN_TRANSACTION', 'PAYMENT_REVERSED']

/**
 * Payment processing: durable inbox, verification with the provider, and exactly-once application.
 *
 * Exactly-once is enforced by the database (UNIQUE obligation_id and provider_transaction_id in
 * payment_applications, UNIQUE (subscription, seq) for obligations) inside a single transaction.
 *
 * Lock order (shared with checkout, subscriptions and the scheduler, so they cannot deadlock):
 * store → subscription → obligation → attempt → provider transaction.
 *
 * Money that cannot be applied (second approval, wrong amount, stale period) is always recorded and
 * opens a conciliable incident; it is never refunded or credited without an explicit decision.
 */
export class PaymentProcessor {
  /** Last provider lookup per attempt made for a waiting buyer (per process: it only limits outgoing calls). */
  private readonly lookups = new Map<string, number>()

  constructor (private readonly d: BillingDeps) {}

  /** Webhook entry: verify authenticity, store durably, acknowledge. Processing is asynchronous. */
  async ingestWebhook (providerName: string, rawBody: Buffer, headers: Record<string, string | string[] | undefined>): Promise<{ stored: boolean, eventId: string | null }> {
    const provider = this.d.providers.get(providerName)
    if (provider.events === undefined) throw new DomainError('PROVIDER_NOT_AVAILABLE', 'provider has no events')
    let ev
    try {
      ev = provider.events.verifyEvent(rawBody, headers)
    } catch (e) {
      if (e instanceof ProviderSignatureError) throw new WebhookRejectedError(e.message)
      throw new WebhookRejectedError('malformed event')
    }
    let payload: Record<string, unknown>
    try { payload = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown> } catch { throw new WebhookRejectedError('malformed event') }
    const stored = await this.d.repo.insertInboxEvent({ provider: providerName, eventKey: ev.eventKey, eventType: ev.eventType, providerTxId: ev.providerTxId, payload })
    if (stored === null) return { stored: false, eventId: null } // duplicate delivery
    await this.d.repo.scheduleTask({ kind: 'PROCESS_EVENT', subjectId: stored.id, runAt: this.d.clock.now() })
    return { stored: true, eventId: stored.id }
  }

  /** Never trusts event data: re-reads the transaction from the provider with server credentials. */
  async processInboxEvent (eventId: string): Promise<void> {
    const ev = await this.d.repo.findInboxEvent(eventId)
    if (ev === null || ev.processedAt !== null) return
    if (ev.providerTxId !== null) await this.syncTransaction(ev.provider, ev.providerTxId)
    await this.d.repo.markInboxEvent(eventId, { processedAt: this.d.clock.now() })
  }

  async syncTransaction (providerName: string, providerTxId: string, expectedReference?: string): Promise<ApplyOutcome> {
    const provider = this.d.providers.get(providerName)
    const tx = await provider.query.getTransaction(providerTxId)
    if (tx === null) throw new DomainError('NOT_FOUND', 'provider transaction not found')
    if (expectedReference !== undefined && tx.reference !== expectedReference) throw new DomainError('FORBIDDEN', 'transaction does not belong to this attempt')
    return await this.applyProviderTransaction(providerName, tx)
  }

  async applyProviderTransaction (providerName: string, t: ProviderTransaction): Promise<ApplyOutcome> {
    return await this.d.uow.run(async tx => {
      const now = this.d.clock.now()
      const attempt = await this.lockAttemptGraph(providerName, t.reference, tx)
      let ptx = await this.d.repo.findProviderTx(providerName, t.providerTxId, tx, true)
      let previous: ProviderTxRecord['status'] | null = null
      const isNew = ptx === null
      if (ptx === null) {
        ptx = await this.d.repo.insertProviderTx({ provider: providerName, providerTxId: t.providerTxId, reference: t.reference, status: t.status, amountCents: t.amountCents, currency: t.currency, paymentMethodType: t.paymentMethodType, finalizedAt: t.finalizedAt }, tx)
      } else if (canTransitionTx(ptx.status, t.status)) {
        previous = ptx.status
        await this.d.repo.updateProviderTx(ptx.id, { status: t.status, finalizedAt: t.finalizedAt ?? ptx.finalizedAt, paymentMethodType: t.paymentMethodType }, tx)
        ptx = { ...ptx, status: t.status, finalizedAt: t.finalizedAt ?? ptx.finalizedAt }
      } else if (ptx.status !== t.status) {
        // Out-of-order/stale status (e.g. PENDING after APPROVED): never regress.
        await this.d.repo.audit({ actorType: 'PROVIDER', actorId: providerName, action: 'payment.stale_status_ignored', subjectType: 'provider_tx', subjectId: ptx.id, data: { current: ptx.status, received: t.status } }, tx)
        return 'IGNORED_STALE'
      }

      if (attempt === null) {
        if (t.status === 'APPROVED') {
          await this.openIncident({ kind: 'ORPHAN_TRANSACTION', storeId: null, ptx, obligationId: null, amountCents: t.amountCents, currency: t.currency, details: { reference: t.reference } }, tx)
        }
        return 'ORPHAN'
      }

      const current = ptx
      const known = (await this.d.repo.listProviderTxs(providerName, t.reference, tx)).filter(o => o.id !== current.id)
      const merged = mergeAttemptStatus(attempt.status, t.status, known.map(o => o.status))
      // Polling repeats the same answer: only news is written, or an attempt left behind its stored transactions
      // (UNKNOWN and VOIDED are decisions, a repeated status does not undo them).
      const isBehind = merged !== attempt.status && attempt.status !== 'UNKNOWN' && attempt.status !== 'VOIDED'
      if (isNew || previous !== null || isBehind) await this.recordAttemptResult(attempt, merged, [ptx, ...known], now, tx)

      if (t.status === 'APPROVED') return await this.applyApproval(attempt, ptx, t, now, tx)
      if (t.status === 'VOIDED' && previous === 'APPROVED') {
        const outcome = await this.reverse(ptx, now, 'VOIDED', tx)
        // The payment that covered the period is gone, even if a duplicate approval of the same link remains.
        if (outcome === 'REVERSED' && merged !== 'VOIDED') await this.d.repo.updateAttempt(attempt.id, { status: 'VOIDED' }, tx)
        return outcome
      }
      return 'STATUS_UPDATED'
    })
  }

  /** `txs[0]` is the transaction just received; the attempt keeps the id of the one that explains its status. */
  private async recordAttemptResult (attempt: AttemptRecord, status: AttemptRecord['status'], txs: ProviderTxRecord[], now: Date, tx: Tx): Promise<void> {
    const received = txs[0]
    const reopened = isAttemptOpen(status) && !isAttemptOpen(attempt.status)
    const nextReconcileAt = reopened ? addSeconds(now, RECONCILE_SOON_SECONDS) : isAttemptOpen(status) ? attempt.nextReconcileAt : null
    const lastProviderTxId = txs.find(o => o.status === status)?.providerTxId ?? attempt.lastProviderTxId ?? received.providerTxId
    await this.d.repo.updateAttempt(attempt.id, { status, lastProviderTxId, nextReconcileAt }, tx)
    if (reopened && nextReconcileAt !== null) {
      // Its task may have finished when the attempt was closed. Future runs are replaced; a run in progress sees the new date and stops.
      await this.d.repo.cancelTasks('RECONCILE_ATTEMPT', attempt.id, tx)
      await this.d.repo.scheduleTask({ kind: 'RECONCILE_ATTEMPT', subjectId: attempt.id, runAt: nextReconcileAt }, tx)
    }
    await this.d.repo.audit({ actorType: 'PROVIDER', actorId: received.provider, action: `payment.tx_${received.status.toLowerCase()}`, subjectType: 'attempt', subjectId: attempt.id, data: { providerTxId: received.providerTxId, amountCents: received.amountCents } }, tx)
  }

  /** Locks store → subscription → obligation → attempt (global lock order). */
  private async lockAttemptGraph (providerName: string, reference: string, tx: Tx): Promise<AttemptRecord | null> {
    const found = await this.d.repo.findAttemptByReference(providerName, reference, tx)
    if (found === null) return null
    await this.d.repo.findStore(found.storeId, tx, true)
    await this.d.repo.findSubscriptionByStore(found.storeId, tx, true)
    await this.d.repo.findObligation(found.obligationId, tx, true)
    return await this.d.repo.findAttemptByReference(providerName, reference, tx, true)
  }

  private async openIncident (i: { kind: IncidentKind, storeId: string | null, ptx: ProviderTxRecord, obligationId: string | null, amountCents: number, currency: string, details: Record<string, unknown> }, tx: Tx): Promise<void> {
    // Idempotent: a repeated event for the same transaction never opens a second incident.
    const created = await this.d.repo.recordIncident({ kind: i.kind, storeId: i.storeId, providerTransactionId: i.ptx.id, obligationId: i.obligationId, amountCents: i.amountCents, currency: i.currency, details: i.details }, tx)
    if (!created) return
    await this.d.repo.appendOutbox({ type: 'PAYMENT_INCIDENT', aggregateId: i.storeId ?? i.ptx.id, payload: { kind: i.kind, providerTxId: i.ptx.providerTxId, amountCents: i.amountCents, currency: i.currency } }, tx)
    await this.d.repo.audit({ actorType: 'SYSTEM', actorId: null, action: 'payment.incident_opened', subjectType: 'provider_tx', subjectId: i.ptx.id, data: { kind: i.kind, ...i.details } }, tx)
  }

  private async applyApproval (attempt: AttemptRecord, ptx: ProviderTxRecord, t: ProviderTransaction, now: Date, tx: Tx): Promise<ApplyOutcome> {
    if (await this.d.repo.findApplicationByProviderTx(ptx.id, tx) !== null) return 'ALREADY_APPLIED'
    // Support may be refunding or crediting it: a repeated approval never overrides that, even if the period is free now.
    const incident = await this.d.repo.findTransactionIncident(ptx.id, MONEY_INCIDENTS, tx)
    if (incident !== null) return incident.kind === 'DUPLICATE_APPROVAL' || incident.kind === 'AMOUNT_MISMATCH' ? incident.kind : 'UNAPPLIED'
    const obligation = await this.d.repo.findObligation(attempt.obligationId, tx)
    if (obligation === null) throw new Error('obligation missing for attempt')
    const sub = await this.d.repo.findSubscription(obligation.subscriptionId, tx)
    if (sub === null) throw new Error('subscription missing for obligation')
    const excess = async (kind: IncidentKind, details: Record<string, unknown>): Promise<void> => {
      await this.openIncident({ kind, storeId: sub.storeId, ptx, obligationId: obligation.id, amountCents: t.amountCents, currency: t.currency, details }, tx)
    }

    if (t.amountCents !== obligation.amountCents || t.currency !== obligation.currency) {
      await excess('AMOUNT_MISMATCH', { expected: obligation.amountCents, received: t.amountCents, currency: t.currency })
      return 'AMOUNT_MISMATCH'
    }
    if (obligation.status === 'PAID' || obligation.status === 'REVERSED') {
      // Two real approvals for the same period: both are recorded, coverage is applied once.
      await excess('DUPLICATE_APPROVAL', { obligationId: obligation.id, seq: obligation.seq })
      return 'DUPLICATE_APPROVAL'
    }
    if (obligation.seq !== sub.paidSeq + 1) {
      await excess('UNAPPLIED_PAYMENT', { reason: 'stale obligation sequence', seq: obligation.seq, paidSeq: sub.paidSeq })
      return 'UNAPPLIED'
    }
    if (obligation.status === 'VOIDED') {
      // Money is real: honour it if nothing else may pay this period. Void the replacement first.
      const open = await this.d.repo.findOpenObligation(sub.id, tx, true)
      if (open !== null) {
        if ((await this.d.repo.listAttempts(open.id, tx)).some(a => mayStillBePaid(a, now))) {
          await excess('UNAPPLIED_PAYMENT', { reason: 'replacement obligation in flight', replacementObligationId: open.id })
          return 'UNAPPLIED'
        }
        await this.d.repo.markObligation(open.id, { status: 'VOIDED', voidReason: 'SUPERSEDED_BY_LATE_PAYMENT' }, tx)
      }
    }
    await this.applyToObligation(sub, obligation, ptx, t.finalizedAt ?? now, now, tx)
    return 'APPLIED'
  }

  /**
   * Applies verified money to one obligation: period, coverage, application, receipt, lifecycle.
   * Callers must hold the store and subscription locks. Also used to credit a conciliated excess.
   */
  async applyToObligation (sub: SubscriptionState, obligation: ObligationRecord, ptx: ProviderTxRecord, approvedAt: Date, now: Date, tx: Tx): Promise<ApplicationRecord> {
    const settings = await this.d.repo.getSettings(tx)
    const trial = await this.d.repo.findTrial(sub.storeId, tx)
    const decision = planPaidPeriod({ sub, trial, interval: obligation.priceSnapshot.interval, approvedAt, zone: settings.timezone })
    const store = await this.d.repo.findStore(sub.storeId, tx)
    const saved = await persistSubscription(this.d, withPaidPeriod(sub, decision, obligation.priceSnapshot), { settings, trial, adminHold: store?.adminHold ?? false, now }, tx)

    const application = await this.d.repo.createApplication({ obligationId: obligation.id, providerTransactionId: ptx.id, subscriptionId: sub.id, periodStartAt: decision.periodStart, periodEndAt: decision.periodEnd, appliedAt: now }, tx)
    await this.d.repo.markObligation(obligation.id, { status: 'PAID', periodStartAt: decision.periodStart, periodEndAt: decision.periodEnd, paidAt: approvedAt }, tx)
    const receipt = await this.d.repo.createReceipt({ storeId: sub.storeId, applicationId: application.id, amountCents: ptx.amountCents, currency: ptx.currency, provider: ptx.provider, providerTxId: ptx.providerTxId, periodStartAt: decision.periodStart, periodEndAt: decision.periodEnd, issuedAt: now }, tx)

    // A scheduled change for another price stays requested and moves to the new end of the paid term.
    const change = await this.d.repo.findPendingChange(sub.id, tx)
    if (change !== null) {
      if (change.newPriceId === obligation.priceId) await this.d.repo.setScheduledChangeStatus(change.id, 'APPLIED', tx)
      else if (saved.coverageEndsAt !== null) await this.d.repo.rescheduleChange(change.id, saved.coverageEndsAt, tx)
    }

    await this.d.repo.appendOutbox({
      type: 'PAYMENT_APPLIED',
      aggregateId: sub.storeId,
      payload: { applicationId: application.id, receiptId: receipt.id, storeId: sub.storeId, amountCents: ptx.amountCents, currency: ptx.currency, periodStartAt: decision.periodStart.toISOString(), periodEndAt: decision.periodEnd.toISOString(), paidAt: approvedAt.toISOString(), description: obligation.priceSnapshot.label }
    }, tx)
    await this.d.repo.audit({ actorType: 'SYSTEM', actorId: null, action: 'payment.applied', subjectType: 'store', subjectId: sub.storeId, data: { obligationId: obligation.id, kind: decision.kind, periodStart: decision.periodStart.toISOString(), periodEnd: decision.periodEnd.toISOString() } }, tx)
    return application
  }

  /** Void/refund/chargeback of an applied payment. History is kept; only unconsumed time of that period is removed. */
  private async reverse (ptx: ProviderTxRecord, now: Date, cause: string, tx: Tx): Promise<ApplyOutcome> {
    const application = await this.d.repo.findApplicationByProviderTx(ptx.id, tx)
    if (application === null || application.reversedAt !== null) return 'STATUS_UPDATED'
    const sub = await this.d.repo.findSubscription(application.subscriptionId, tx, true)
    if (sub === null) throw new Error('subscription missing')
    await this.d.repo.markObligation(application.obligationId, { status: 'REVERSED' }, tx)
    await this.d.repo.markApplicationReversed(application.id, now, tx)
    const settings = await this.d.repo.getSettings(tx)
    const trial = await this.d.repo.findTrial(sub.storeId, tx)
    const store = await this.d.repo.findStore(sub.storeId, tx)
    const saved = await persistSubscription(this.d, withReversedPeriod(sub, { start: application.periodStartAt, end: application.periodEndAt }, now), { settings, trial, adminHold: store?.adminHold ?? false, now }, tx)
    const details = { cause, applicationId: application.id, coverageBefore: sub.coverageEndsAt?.toISOString() ?? null, coverageAfter: saved.coverageEndsAt?.toISOString() ?? null }
    await this.openIncident({ kind: 'PAYMENT_REVERSED', storeId: sub.storeId, ptx, obligationId: application.obligationId, amountCents: ptx.amountCents, currency: ptx.currency, details }, tx)
    await this.d.repo.appendOutbox({ type: 'PAYMENT_REVERSED', aggregateId: sub.storeId, payload: { applicationId: application.id, storeId: sub.storeId, amountCents: ptx.amountCents, cause } }, tx)
    await this.d.repo.audit({ actorType: 'SYSTEM', actorId: null, action: 'payment.reversed', subjectType: 'store', subjectId: sub.storeId, data: details }, tx)
    return 'REVERSED'
  }

  /** From here on a missing result is no longer waited for. */
  private async reconcileWindowEnd (attempt: AttemptRecord): Promise<Date> {
    return addSeconds(attempt.createdAt, (await this.d.repo.getSettings()).reconcileWindowHours * 3600)
  }

  /**
   * Reconciliation of an attempt (lost/late webhook, timeouts). A refused or replaced link stays payable, so it is
   * followed until the provider answers once after the link has ended. A paid one is asked again only then. While
   * another transaction of a paid or voided link is pending the follow-up goes on: a second charge must not go
   * unnoticed. It always ends with the 24 h window, also when the provider keeps failing.
   * Returns the next run time, or null when finished or when this run already scheduled the next one (reopened).
   */
  async reconcileAttempt (attemptId: string): Promise<Date | null> {
    const now = this.d.clock.now()
    const attempt = await this.d.repo.findAttempt(attemptId)
    if (attempt === null || attempt.status === 'UNKNOWN') return null
    let answered = false
    let failed = false
    try {
      answered = await this.askProvider(attempt)
    } catch (e) {
      // Not rethrown: a task that fails for hours is abandoned and nobody would close the window.
      if (!(e instanceof ProviderUnavailableError)) throw e
      failed = true
      this.d.logger.error('provider lookup failed', { attemptId, error: e })
    }
    if (answered && isExpiredUnpaid(attempt, now)) await this.expireUnpaid(attempt)
    const after = await this.d.repo.findAttempt(attemptId)
    if (after === null || after.status === 'UNKNOWN') return null
    if (after.nextReconcileAt !== null && after.nextReconcileAt.getTime() !== attempt.nextReconcileAt?.getTime()) return null

    const linkEnd = addSeconds(after.expiresAt, CHECKOUT_EXPIRY_GRACE_SECONDS)
    const isPaid = after.status === 'APPROVED'
    const isWaiting = isAttemptOpen(after.status) || (await this.d.repo.listProviderTxs(after.provider, after.reference)).some(t => t.status === 'PENDING')
    if (now.getTime() >= linkEnd.getTime() && !isWaiting && (isPaid ? !failed : answered)) return null
    const windowEnd = await this.reconcileWindowEnd(after)
    if (now.getTime() >= windowEnd.getTime()) {
      await this.closeReconcileWindow(after)
      return null
    }
    if (isPaid && !isWaiting && now.getTime() < linkEnd.getTime()) return linkEnd
    const age = now.getTime() - after.createdAt.getTime()
    const regular = addSeconds(now, age < 30 * 60_000 ? RECONCILE_SOON_SECONDS : 3600)
    // One run right when the link ends: the buyer can choose a plan again without waiting for the hourly pass.
    const next = linkEnd.getTime() > now.getTime() && linkEnd.getTime() < regular.getTime() ? linkEnd : regular
    return next.getTime() > windowEnd.getTime() ? windowEnd : next
  }

  /**
   * Asks for the last known transaction and then for the whole reference: the buyer may have retried in the same
   * page with both webhooks lost. False when "no payment" cannot be concluded (no lookup by reference).
   */
  private async askProvider (attempt: AttemptRecord): Promise<boolean> {
    if (!this.d.providers.has(attempt.provider)) {
      this.d.logger.warn('provider not configured, attempt cannot be looked up', { attemptId: attempt.id, provider: attempt.provider })
      return false
    }
    if (attempt.lastProviderTxId !== null && isAttemptOpen(attempt.status)) {
      try {
        await this.syncTransaction(attempt.provider, attempt.lastProviderTxId)
      } catch (e) {
        if (!(e instanceof DomainError && e.code === 'NOT_FOUND')) throw e
        // We already have this transaction stored: a "not found" is no result, the stored state stays.
        this.d.logger.warn('known transaction not found at the provider', { attemptId: attempt.id, providerTxId: attempt.lastProviderTxId })
      }
    }
    return await this.syncByReference(attempt)
  }

  /** Applies every transaction of the reference. False when the provider has no such lookup or did not give a usable answer. */
  private async syncByReference (attempt: AttemptRecord): Promise<boolean> {
    const found = await this.d.providers.get(attempt.provider).query.findByReference?.(attempt.reference) ?? null
    if (found === null) return false
    // Approval first, so it is credited even if a later one fails; pending before refusals, so the attempt is not closed and reopened.
    const rank = (t: ProviderTransaction): number => t.status === 'APPROVED' ? 0 : t.status === 'PENDING' ? 1 : 2
    for (const t of [...found].sort((a, b) => rank(a) - rank(b))) {
      // UNKNOWN is closed and under manual review: only a result may change it, never a PENDING seen by polling.
      if (t.reference !== attempt.reference || (attempt.status === 'UNKNOWN' && t.status === 'PENDING')) continue
      await this.applyProviderTransaction(attempt.provider, t)
    }
    return true
  }

  /** The link ended and the provider knows no transaction. A late approval is still honoured (applyApproval). */
  private async expireUnpaid (attempt: AttemptRecord): Promise<void> {
    await this.d.uow.run(async tx => {
      await this.d.repo.findStore(attempt.storeId, tx, true)
      const a = await this.d.repo.findAttempt(attempt.id, tx, true)
      // Re-read under lock: a webhook may have recorded a transaction since the lookup.
      if (a === null || !isExpiredUnpaid(a, this.d.clock.now())) return
      await this.d.repo.updateAttempt(a.id, { status: 'EXPIRED', nextReconcileAt: null }, tx)
      await this.d.repo.cancelTasks('RECONCILE_ATTEMPT', a.id, tx)
      await this.d.repo.audit({ actorType: 'SYSTEM', actorId: null, action: 'payment.checkout_expired', subjectType: 'attempt', subjectId: a.id, data: { expiresAt: a.expiresAt.toISOString() } }, tx)
    })
  }

  /**
   * A buyer is waiting for this attempt: ask the provider now instead of waiting for the webhook or the worker.
   * At most one lookup every LOOKUP_INTERVAL_MS per attempt; a provider outage leaves the stored state.
   */
  async refreshForBuyer (attemptId: string): Promise<void> {
    const now = this.d.clock.now().getTime()
    const last = this.lookups.get(attemptId)
    if (last !== undefined && Math.abs(now - last) < LOOKUP_INTERVAL_MS) return
    if (this.lookups.size >= MAX_TRACKED_LOOKUPS) this.lookups.clear()
    this.lookups.set(attemptId, now)
    await this.reconcileAttempt(attemptId)
  }

  /**
   * Before a new link for a period: its latest links may have been paid with the webhook lost, also one that was
   * declined and retried in the same page or replaced by a price change. Throws when the provider is down: creating
   * another link without knowing could charge twice; unless the period turned out to be paid, which is the answer
   * the buyer needs. Attempts still open after the 24 h window are closed here if the worker did not do it.
   * Returns the attempts whose provider offers no usable lookup.
   */
  async settleEarlierAttempts (subscriptionId: string, seq: number): Promise<Set<string>> {
    const now = this.d.clock.now().getTime()
    const earlier = (await this.d.repo.listPeriodAttempts(subscriptionId, seq)).filter(a => a.status !== 'APPROVED')
    const overdue = new Set<string>()
    for (const a of earlier) if (isAttemptOpen(a.status) && now >= (await this.reconcileWindowEnd(a)).getTime()) overdue.add(a.id)
    const unanswered = new Set<string>()
    let failure: Error | null = null
    for (const [i, a] of earlier.entries()) {
      if (i < earlier.length - MAX_EARLIER_ATTEMPTS && !overdue.has(a.id)) continue
      try {
        if (failure === null && !await this.askProvider(a)) unanswered.add(a.id)
      } catch (e) {
        failure = e as Error
      }
      if (overdue.has(a.id)) await this.closeReconcileWindow(a)
    }
    if (failure !== null) {
      if (((await this.d.repo.findSubscription(subscriptionId))?.paidSeq ?? 0) < seq) throw failure
      this.d.logger.error('lookup failed after the period was paid', { subscriptionId, error: failure })
    }
    return unanswered
  }

  /**
   * Without a provider transaction the attempt simply expired. With one that never became final we
   * cannot conclude: mark it UNKNOWN (it no longer blocks new payments) and open an incident. A paid or voided
   * attempt keeps its status, but another transaction of its link that is still pending gets the same incident.
   */
  private async closeReconcileWindow (attempt: AttemptRecord): Promise<void> {
    await this.d.uow.run(async tx => {
      await this.d.repo.findStore(attempt.storeId, tx, true)
      const a = await this.d.repo.findAttempt(attempt.id, tx, true)
      const isPaidOrVoided = a?.status === 'APPROVED' || a?.status === 'VOIDED'
      if (a === null || (!isAttemptOpen(a.status) && !isPaidOrVoided)) return
      const status = isPaidOrVoided ? a.status : a.lastProviderTxId !== null ? 'UNKNOWN' : 'EXPIRED'
      await this.d.repo.updateAttempt(a.id, { status, nextReconcileAt: null }, tx)
      for (const ptx of await this.d.repo.listProviderTxs(a.provider, a.reference, tx)) {
        if (ptx.status === 'PENDING') await this.openIncident({ kind: 'UNRESOLVED_ATTEMPT', storeId: a.storeId, ptx, obligationId: a.obligationId, amountCents: a.amountCents, currency: a.currency, details: { attemptId: a.id, lastStatus: ptx.status } }, tx)
      }
      await this.d.repo.audit({ actorType: 'SYSTEM', actorId: null, action: 'payment.reconcile_window_closed', subjectType: 'attempt', subjectId: a.id, data: { status } }, tx)
    })
  }
}
