import { addCalendarDays, addIntervals, maxDate } from './calendar'
import { type BillingInterval, sameInterval } from './interval'

export type SubscriptionStatus = 'TRIALING' | 'ACTIVE' | 'PAST_DUE' | 'TRIAL_EXPIRED' | 'SUSPENDED' | 'CANCELED' | 'NONE'

/** Why commercial operation is blocked. LICENSE_UNVERIFIED is computed by the POS, never by the cloud. */
export type BlockReason = 'NO_TRIAL' | 'TRIAL_EXPIRED' | 'UNPAID' | 'PAYMENT_REVERSED' | 'CANCELED' | 'ADMIN_HOLD'

export interface Trial { storeId: string, startedAt: Date, endsAt: Date }

export interface SubscriptionState {
  id: string
  storeId: string
  status: SubscriptionStatus
  currentPriceId: string | null
  anchorAt: Date | null
  anchorInterval: BillingInterval | null
  periodsSinceAnchor: number
  coverageEndsAt: Date | null
  graceDays: number
  paidSeq: number
  cancelAtPeriodEnd: boolean
  reversed: boolean
  version: number
}

/** Conditions accepted for one period, frozen at checkout time (never re-read from the live price). */
export interface PriceSnapshot {
  priceId: string
  planId: string
  planCode: string
  interval: BillingInterval
  amountCents: number
  currency: string
  graceDays: number
  label: string
  entitlements: Record<string, unknown>
}

export type PeriodKind = 'FIRST' | 'TRIAL_RESERVATION' | 'EARLY_RENEWAL' | 'REACTIVATION'

export interface PeriodDecision {
  kind: PeriodKind
  periodStart: Date
  periodEnd: Date
  anchorAt: Date
  anchorInterval: BillingInterval
  periodsSinceAnchor: number
}

/**
 * Decides which period a verified payment buys.
 *
 * - Coverage still running (or inside commercial grace): extend from the current end, keeping the
 *   remaining days and the anchor (early renewal).
 * - Trial still running and nothing paid yet: the paid cycle starts when the trial ends (free days kept).
 * - Otherwise (trial expired, subscription suspended): the cycle starts at the effective approval
 *   instant. Suspended time is never charged.
 */
export const planPaidPeriod = (input: {
  sub: SubscriptionState
  trial: Trial | null
  interval: BillingInterval
  approvedAt: Date
  zone: string
}): PeriodDecision => {
  const { sub, trial, interval, approvedAt, zone } = input
  const coverageEnd = sub.coverageEndsAt
  const continuityLimit = coverageEnd !== null ? addCalendarDays(coverageEnd, sub.graceDays, zone) : null

  if (coverageEnd !== null && continuityLimit !== null && approvedAt.getTime() < continuityLimit.getTime()) {
    if (sub.anchorAt !== null && sub.anchorInterval !== null && sameInterval(sub.anchorInterval, interval)) {
      const n = sub.periodsSinceAnchor + 1
      return {
        kind: 'EARLY_RENEWAL',
        periodStart: coverageEnd,
        periodEnd: addIntervals(sub.anchorAt, interval, n, zone),
        anchorAt: sub.anchorAt,
        anchorInterval: interval,
        periodsSinceAnchor: n
      }
    }
    // Frequency change at the end of the paid term: new anchor series at the current end.
    return { kind: 'EARLY_RENEWAL', periodStart: coverageEnd, periodEnd: addIntervals(coverageEnd, interval, 1, zone), anchorAt: coverageEnd, anchorInterval: interval, periodsSinceAnchor: 1 }
  }

  if (coverageEnd === null && trial !== null && approvedAt.getTime() < trial.endsAt.getTime()) {
    return { kind: 'TRIAL_RESERVATION', periodStart: trial.endsAt, periodEnd: addIntervals(trial.endsAt, interval, 1, zone), anchorAt: trial.endsAt, anchorInterval: interval, periodsSinceAnchor: 1 }
  }

  const start = maxDate(approvedAt, trial?.endsAt) ?? approvedAt
  return {
    kind: sub.paidSeq === 0 ? 'FIRST' : 'REACTIVATION',
    periodStart: start,
    periodEnd: addIntervals(start, interval, 1, zone),
    anchorAt: start,
    anchorInterval: interval,
    periodsSinceAnchor: 1
  }
}

/** Returns the subscription after applying a paid period. Pure. */
export const withPaidPeriod = (sub: SubscriptionState, d: PeriodDecision, price: PriceSnapshot): SubscriptionState => ({
  ...sub,
  currentPriceId: price.priceId,
  anchorAt: d.anchorAt,
  anchorInterval: d.anchorInterval,
  periodsSinceAnchor: d.periodsSinceAnchor,
  coverageEndsAt: maxDate(sub.coverageEndsAt, d.periodEnd),
  graceDays: price.graceDays,
  paidSeq: sub.paidSeq + 1,
  reversed: false,
  cancelAtPeriodEnd: false
})

/**
 * Reversal (void/refund/chargeback) of an applied payment. No retroactive effect: only the part of the
 * reversed period that had not been consumed at the reversal instant is removed from the coverage.
 * Later periods that are still paid keep their full duration (they move earlier), so a reversal never
 * erases money paid for other periods. A period already consumed removes nothing (the debt is handled
 * through the incident, not by cutting service that later payments cover).
 */
export const withReversedPeriod = (sub: SubscriptionState, period: { start: Date, end: Date }, reversedAt: Date): SubscriptionState => {
  const from = Math.max(period.start.getTime(), reversedAt.getTime())
  const removed = Math.max(0, period.end.getTime() - from)
  if (removed === 0 || sub.coverageEndsAt === null) return { ...sub }
  const coverage = new Date(Math.max(sub.coverageEndsAt.getTime() - removed, from))
  return { ...sub, coverageEndsAt: coverage, anchorAt: null, anchorInterval: null, periodsSinceAnchor: 0, reversed: coverage.getTime() <= reversedAt.getTime() }
}

export interface AccessDecision {
  allowed: boolean
  status: SubscriptionStatus
  reason: BlockReason | null
  /** Commercial cut-off (trial end or paid coverage + grace). Null when nothing grants access. */
  entitledUntil: Date | null
  trialEndsAt: Date | null
  coverageEndsAt: Date | null
}

/**
 * Derives the right to operate from times, not from the stored status, so the cut-off is
 * respected even if background jobs are late. An administrative hold is independent from debt.
 */
export const deriveAccess = (input: {
  now: Date
  trial: Trial | null
  sub: SubscriptionState | null
  adminHold: boolean
  zone: string
}): AccessDecision => {
  const { now, trial, sub, adminHold, zone } = input
  const coverageEnd = sub?.coverageEndsAt ?? null
  const paidUntil = coverageEnd !== null && sub !== null ? addCalendarDays(coverageEnd, sub.graceDays, zone) : null
  const trialEnd = trial?.endsAt ?? null
  const entitledUntil = maxDate(trialEnd, paidUntil)
  const t = now.getTime()

  let status: SubscriptionStatus
  let reason: BlockReason | null = null
  if (entitledUntil === null) {
    status = 'NONE'
    reason = 'NO_TRIAL'
  } else if (t < entitledUntil.getTime()) {
    if (trialEnd !== null && t < trialEnd.getTime()) status = 'TRIALING'
    else if (coverageEnd !== null && t >= coverageEnd.getTime()) status = 'PAST_DUE'
    else status = 'ACTIVE'
  } else if (sub?.reversed === true) {
    status = 'SUSPENDED'
    reason = 'PAYMENT_REVERSED'
  } else if (sub?.cancelAtPeriodEnd === true && coverageEnd !== null) {
    status = 'CANCELED'
    reason = 'CANCELED'
  } else if (coverageEnd !== null) {
    status = 'SUSPENDED'
    reason = 'UNPAID'
  } else {
    status = 'TRIAL_EXPIRED'
    reason = 'TRIAL_EXPIRED'
  }
  if (adminHold) reason = 'ADMIN_HOLD'
  return { allowed: reason === null, status, reason, entitledUntil, trialEndsAt: trialEnd, coverageEndsAt: coverageEnd }
}

/** Next instant at which the stored status must be re-evaluated by the scheduler. */
export const nextStatusCheckAt = (a: AccessDecision, sub: SubscriptionState | null, now: Date): Date | null => {
  const candidates = [a.trialEndsAt, a.coverageEndsAt, a.entitledUntil].filter((d): d is Date => d !== null && d.getTime() > now.getTime())
  if (sub === null && a.trialEndsAt === null) return null
  return candidates.length === 0 ? null : candidates.reduce((m, d) => (d.getTime() < m.getTime() ? d : m))
}
