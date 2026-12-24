import { addCalendarDays, addSeconds } from '../../domain/calendar'
import { buildPermitClaims, type EnforcementMode, type PermitClaims } from '../../domain/entitlement'
import { DomainError } from '../../domain/errors'
import { isAttemptOpen, mayStillBePaid } from '../../domain/payment'
import { type AccessDecision, deriveAccess, type SubscriptionState, type Trial } from '../../domain/subscription'
import { type BillingDeps } from '../context'
import { type BillingSettings, type InstallationRecord, type ObligationRecord, type ScheduledChangeRecord, type Tx } from '../ports/repositories'
import { resolvePlanFor } from './plan-resolution'

export interface SubscriptionOverview {
  storeId: string
  access: AccessDecision
  trial: Trial | null
  subscription: Pick<SubscriptionState, 'id' | 'status' | 'currentPriceId' | 'coverageEndsAt' | 'cancelAtPeriodEnd' | 'graceDays'> | null
  openObligation: Pick<ObligationRecord, 'id' | 'amountCents' | 'currency' | 'priceId'> | null
  scheduledChange: ScheduledChangeRecord | null
  /** Next charge date: end of the paid term unless renewal was cancelled. */
  nextChargeAt: Date | null
  accessEndsAt: Date | null
}

/** Schedules the status re-evaluation and reminders for a store. Called inside the same transaction as the change. */
export const scheduleLifecycleTasks = async (d: BillingDeps, storeId: string, settings: BillingSettings, trial: Trial | null, sub: SubscriptionState | null, now: Date, tx: Tx): Promise<void> => {
  await d.repo.cancelTasks('SUBSCRIPTION_STATUS', storeId, tx)
  await d.repo.cancelTasks('REMINDER', storeId, tx)
  const access = deriveAccess({ now, trial, sub, adminHold: false, zone: settings.timezone })
  const checkpoints = [access.trialEndsAt, access.coverageEndsAt, access.entitledUntil]
    .filter((x): x is Date => x !== null && x.getTime() > now.getTime())
  for (const at of new Set(checkpoints.map(x => x.getTime()))) {
    await d.repo.scheduleTask({ kind: 'SUBSCRIPTION_STATUS', subjectId: storeId, runAt: new Date(at) }, tx)
  }
  // Reminders: before the trial ends (if nothing was bought) or before the paid term ends (if renewing).
  const paidNothing = sub === null || sub.paidSeq === 0
  const dueAt = paidNothing ? access.trialEndsAt : (sub.cancelAtPeriodEnd ? null : sub.coverageEndsAt)
  if (dueAt !== null && dueAt.getTime() > now.getTime()) {
    for (const days of settings.reminderOffsetsDays) {
      const runAt = addCalendarDays(dueAt, -days, settings.timezone)
      if (runAt.getTime() > now.getTime()) {
        await d.repo.scheduleTask({ kind: 'REMINDER', subjectId: storeId, runAt, payload: { type: paidNothing ? 'TRIAL_ENDING' : 'RENEWAL_DUE', dueAt: dueAt.toISOString(), days } }, tx)
      }
    }
  }
}

/**
 * Single way to persist a subscription change: derives the stored status from times, saves with
 * optimistic locking, reschedules lifecycle tasks and bumps the permit sequence (same transaction).
 */
export const persistSubscription = async (d: BillingDeps, next: SubscriptionState, ctx: { settings: BillingSettings, trial: Trial | null, adminHold: boolean, now: Date }, tx: Tx): Promise<SubscriptionState> => {
  const status = deriveAccess({ now: ctx.now, trial: ctx.trial, sub: next, adminHold: ctx.adminHold, zone: ctx.settings.timezone }).status
  const saved = await d.repo.saveSubscription({ ...next, status }, tx)
  await scheduleLifecycleTasks(d, saved.storeId, ctx.settings, ctx.trial, saved, ctx.now, tx)
  await d.repo.bumpEntitlementSeq(saved.storeId, tx)
  return saved
}

export class SubscriptionService {
  constructor (private readonly d: BillingDeps) {}

  /**
   * One free trial per store, shared by all its devices. Idempotent: retries, reinstalls and new
   * devices get the original deadline. No obligation, transaction or debt is created.
   */
  async activateTrial (installation: InstallationRecord): Promise<{ trial: Trial | null, created: boolean }> {
    const now = this.d.clock.now()
    return await this.d.uow.run(async tx => {
      const store = await this.d.repo.findStore(installation.storeId, tx, true) // serializes concurrent activations
      if (store === null) throw new DomainError('STORE_NOT_FOUND', 'store not found')
      const existing = await this.d.repo.findTrial(store.id, tx)
      if (existing !== null) return { trial: existing, created: false }
      const sub = await this.d.repo.findSubscriptionByStore(store.id, tx, true)
      // A store that already paid (e.g. migrated merchant) does not get a trial.
      if (sub !== null && sub.paidSeq > 0) return { trial: null, created: false }
      const settings = await this.d.repo.getSettings(tx)
      const endsAt = addCalendarDays(now, settings.trialDaysByProduct[store.product] ?? settings.trialDays, settings.timezone)
      const { trial, created } = await this.d.repo.insertTrialIfAbsent({ storeId: store.id, startedAt: now, endsAt, installationId: installation.installationId }, tx)
      const s = sub ?? await this.d.repo.createSubscription(store.id, 'TRIALING', settings.defaultGraceDays, tx)
      if (s.status !== 'TRIALING') await this.d.repo.saveSubscription({ ...s, status: 'TRIALING' }, tx)
      await scheduleLifecycleTasks(this.d, store.id, settings, trial, s, now, tx)
      await this.d.repo.bumpEntitlementSeq(store.id, tx)
      await this.d.repo.appendOutbox({ type: 'TRIAL_STARTED', aggregateId: store.id, payload: { storeId: store.id, endsAt: trial.endsAt.toISOString() } }, tx)
      await this.d.repo.audit({ actorType: 'DEVICE', actorId: installation.installationId, action: 'trial.activated', subjectType: 'store', subjectId: store.id, data: { endsAt: trial.endsAt.toISOString() } }, tx)
      return { trial, created }
    })
  }

  async overview (storeId: string): Promise<SubscriptionOverview> {
    const now = this.d.clock.now()
    const store = await this.d.repo.findStore(storeId)
    if (store === null) throw new DomainError('STORE_NOT_FOUND', 'store not found')
    const [settings, trial, sub] = await Promise.all([this.d.repo.getSettings(), this.d.repo.findTrial(storeId), this.d.repo.findSubscriptionByStore(storeId)])
    const access = deriveAccess({ now, trial, sub, adminHold: store.adminHold, zone: settings.timezone })
    const open = sub !== null ? await this.d.repo.findOpenObligation(sub.id) : null
    const change = sub !== null ? await this.d.repo.findPendingChange(sub.id) : null
    const renewing = sub !== null && !sub.cancelAtPeriodEnd
    return {
      storeId,
      access,
      trial,
      subscription: sub === null ? null : { id: sub.id, status: access.status, currentPriceId: sub.currentPriceId, coverageEndsAt: sub.coverageEndsAt, cancelAtPeriodEnd: sub.cancelAtPeriodEnd, graceDays: sub.graceDays },
      openObligation: open === null ? null : { id: open.id, amountCents: open.amountCents, currency: open.currency, priceId: open.priceId },
      scheduledChange: change,
      nextChargeAt: renewing ? (sub.coverageEndsAt ?? trial?.endsAt ?? null) : null,
      accessEndsAt: access.entitledUntil
    }
  }

  /** Voids an OPEN obligation unless a payment for it may be in flight (never risk a double charge). */
  private async voidOpenObligation (sub: SubscriptionState, reason: string, keepPriceId: string | null, tx: Tx): Promise<void> {
    const open = await this.d.repo.findOpenObligation(sub.id, tx, true)
    if (open === null || open.priceId === keepPriceId) return
    const attempts = await this.d.repo.listAttempts(open.id, tx)
    const now = this.d.clock.now()
    if (attempts.some(a => mayStillBePaid(a, now))) {
      throw new DomainError('PAYMENT_IN_PROGRESS', 'a payment for the current obligation is in progress; wait for its result')
    }
    await this.d.repo.markObligation(open.id, { status: 'VOIDED', voidReason: reason }, tx)
    for (const a of attempts) if (isAttemptOpen(a.status)) await this.d.repo.updateAttempt(a.id, { status: 'EXPIRED', nextReconcileAt: null }, tx)
  }

  /**
   * Locks the store first (global order store -> subscription -> obligation -> attempt) and checks ownership
   * inside the transaction, so no adapter can skip it. Same answer for "missing" and "not yours".
   */
  private async lockOwnedStore (ownerId: string, storeId: string, tx: Tx): Promise<void> {
    const store = await this.d.repo.findStore(storeId, tx, true)
    if (store === null || store.ownerId !== ownerId) throw new DomainError('STORE_NOT_FOUND', 'store not found')
  }

  /** Frequency/price change: effective at the end of the paid term; never overlaps obligations. */
  async schedulePriceChange (ownerId: string, storeId: string, priceId: string): Promise<ScheduledChangeRecord> {
    const now = this.d.clock.now()
    return await this.d.uow.run(async tx => {
      await this.lockOwnedStore(ownerId, storeId, tx)
      const price = await this.d.repo.findPrice(priceId, tx)
      if (price === null || price.status !== 'PUBLISHED') throw new DomainError('PRICE_NOT_AVAILABLE', 'price not available')
      const [store, pricePlan] = await Promise.all([this.d.repo.findStore(storeId, tx), this.d.repo.findPlan(price.planId, tx)])
      if (store === null || pricePlan === null || pricePlan.product !== store.product) throw new DomainError('PRICE_NOT_AVAILABLE', 'price not available for this store')
      const sub = await this.d.repo.findSubscriptionByStore(storeId, tx, true)
      if (sub === null) throw new DomainError('SUBSCRIPTION_NOT_FOUND', 'subscription not found')
      if (await this.d.repo.findPendingChange(sub.id, tx) !== null) throw new DomainError('CHANGE_ALREADY_SCHEDULED', 'a change is already scheduled')
      if (sub.currentPriceId === priceId) throw new DomainError('VALIDATION', 'price already active')
      await this.voidOpenObligation(sub, 'PRICE_CHANGED', priceId, tx)
      const trial = await this.d.repo.findTrial(storeId, tx)
      const effectiveAt = sub.coverageEndsAt ?? trial?.endsAt ?? now
      const change = await this.d.repo.createScheduledChange({ subscriptionId: sub.id, newPriceId: priceId, effectiveAt: effectiveAt.getTime() > now.getTime() ? effectiveAt : now }, tx)
      await this.d.repo.audit({ actorType: 'OWNER', actorId: ownerId, action: 'subscription.price_change_scheduled', subjectType: 'store', subjectId: storeId, data: { priceId, effectiveAt: change.effectiveAt.toISOString() } }, tx)
      return change
    })
  }

  async cancelPriceChange (ownerId: string, storeId: string): Promise<void> {
    await this.d.uow.run(async tx => {
      await this.lockOwnedStore(ownerId, storeId, tx)
      const sub = await this.d.repo.findSubscriptionByStore(storeId, tx, true)
      const change = sub !== null ? await this.d.repo.findPendingChange(sub.id, tx) : null
      if (sub === null || change === null) throw new DomainError('NO_SCHEDULED_CHANGE', 'no scheduled change')
      await this.voidOpenObligation(sub, 'PRICE_CHANGE_CANCELED', sub.currentPriceId, tx)
      await this.d.repo.setScheduledChangeStatus(change.id, 'CANCELED', tx)
      await this.d.repo.audit({ actorType: 'OWNER', actorId: ownerId, action: 'subscription.price_change_canceled', subjectType: 'store', subjectId: storeId }, tx)
    })
  }

  /** Access is kept until the end of the paid term; no new obligations are opened. */
  async setRenewal (ownerId: string, storeId: string, renew: boolean): Promise<void> {
    const now = this.d.clock.now()
    await this.d.uow.run(async tx => {
      await this.lockOwnedStore(ownerId, storeId, tx)
      const sub = await this.d.repo.findSubscriptionByStore(storeId, tx, true)
      if (sub === null) throw new DomainError('SUBSCRIPTION_NOT_FOUND', 'subscription not found')
      if (sub.cancelAtPeriodEnd === !renew) return
      if (!renew) {
        await this.voidOpenObligation(sub, 'RENEWAL_CANCELED', null, tx)
        const change = await this.d.repo.findPendingChange(sub.id, tx)
        if (change !== null) await this.d.repo.setScheduledChangeStatus(change.id, 'CANCELED', tx)
      }
      const saved = await this.d.repo.saveSubscription({ ...sub, cancelAtPeriodEnd: !renew }, tx)
      const [settings, trial] = await Promise.all([this.d.repo.getSettings(tx), this.d.repo.findTrial(storeId, tx)])
      await scheduleLifecycleTasks(this.d, storeId, settings, trial, saved, now, tx)
      await this.d.repo.bumpEntitlementSeq(storeId, tx)
      await this.d.repo.audit({ actorType: 'OWNER', actorId: ownerId, action: renew ? 'subscription.renewal_resumed' : 'subscription.renewal_canceled', subjectType: 'store', subjectId: storeId }, tx)
    })
  }

  async setAdminHold (actor: string, storeId: string, hold: boolean, reason: string | null): Promise<void> {
    await this.d.uow.run(async tx => {
      const store = await this.d.repo.findStore(storeId, tx, true)
      if (store === null) throw new DomainError('STORE_NOT_FOUND', 'store not found')
      await this.d.repo.setAdminHold(storeId, hold, hold ? (reason ?? 'unspecified') : null, tx)
      await this.d.repo.bumpEntitlementSeq(storeId, tx)
      await this.d.repo.audit({ actorType: 'ADMIN', actorId: actor, action: hold ? 'store.hold_set' : 'store.hold_cleared', subjectType: 'store', subjectId: storeId, data: { reason } }, tx)
    })
  }

  async setEnforcementMode (actor: string, storeId: string, mode: EnforcementMode | null): Promise<void> {
    await this.d.uow.run(async tx => {
      const store = await this.d.repo.findStore(storeId, tx, true)
      if (store === null) throw new DomainError('STORE_NOT_FOUND', 'store not found')
      await this.d.repo.setEnforcementMode(storeId, mode, tx)
      await this.d.repo.bumpEntitlementSeq(storeId, tx)
      await this.d.repo.audit({ actorType: 'ADMIN', actorId: actor, action: 'store.enforcement_mode', subjectType: 'store', subjectId: storeId, data: { mode } }, tx)
    })
  }

  /**
   * Signed permit for one installation. Computed from times on every call, so a late scheduler
   * never extends access. Reading a permit never creates charges.
   */
  async issuePermit (installation: InstallationRecord): Promise<{ token: string, claims: PermitClaims }> {
    const now = this.d.clock.now()
    const store = await this.d.repo.findStore(installation.storeId)
    if (store === null) throw new DomainError('STORE_NOT_FOUND', 'store not found')
    const [settings, trial, sub, plan] = await Promise.all([
      this.d.repo.getSettings(), this.d.repo.findTrial(store.id), this.d.repo.findSubscriptionByStore(store.id), resolvePlanFor(this.d, store.id)
    ])
    const access = deriveAccess({ now, trial, sub, adminHold: store.adminHold, zone: settings.timezone })
    const mode: EnforcementMode = settings.enforcementKillSwitch ? 'OBSERVE' : (store.enforcementMode ?? settings.enforcementModeDefault)
    const claims = buildPermitClaims({
      issuer: this.d.config.issuer,
      storeId: store.id,
      installationId: installation.installationId,
      seq: store.entitlementSeq,
      now,
      access,
      mode,
      settings: { offlineMaxSeconds: settings.offlineMaxSeconds, refreshSeconds: settings.refreshSeconds, openOrdersGraceSeconds: settings.openOrdersGraceSeconds },
      plan
    })
    if (claims.exp <= claims.iat) claims.exp = Math.floor(addSeconds(now, 60).getTime() / 1000) // blocked permits still need a verifiable lifetime
    return { token: this.d.signer.sign(claims), claims }
  }
}
