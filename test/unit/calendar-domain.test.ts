import { addCalendarDays, addIntervals } from '../../src/modules/billing/domain/calendar'
import { assertInterval, intervalName, monthlyEquivalentCents } from '../../src/modules/billing/domain/interval'
import { deriveAccess, planPaidPeriod, type SubscriptionState, withPaidPeriod, withReversedPeriod, type PriceSnapshot } from '../../src/modules/billing/domain/subscription'
import { buildPermitClaims } from '../../src/modules/billing/domain/entitlement'
import { canTransitionTx, mergeAttemptStatus } from '../../src/modules/billing/domain/payment'
import { bog, BOGOTA, iso } from '../helpers/harness'

const M = (count: number): { unit: 'MONTH', count: number } => ({ unit: 'MONTH', count })

const sub = (over: Partial<SubscriptionState> = {}): SubscriptionState => ({
  id: 's',
  storeId: 'st',
  status: 'NONE',
  currentPriceId: null,
  anchorAt: null,
  anchorInterval: null,
  periodsSinceAnchor: 0,
  coverageEndsAt: null,
  graceDays: 0,
  paidSeq: 0,
  cancelAtPeriodEnd: false,
  reversed: false,
  version: 0,
  ...over
})
const price = (interval: PriceSnapshot['interval'], graceDays = 0): PriceSnapshot => ({ priceId: 'p', planId: 'pl', planCode: 'c', interval, amountCents: 100, currency: 'COP', graceDays, label: 'x', entitlements: {} })

describe('calendar (America/Bogota, anchor-based)', () => {
  it('monthly anchored on Jan 31 → Feb 28 → Mar 31 (recovers the anchor day)', () => {
    const a = bog('2027-01-31T09:00:00')
    expect(iso(addIntervals(a, M(1), 1, BOGOTA))).toBe(iso(bog('2027-02-28T09:00:00')))
    expect(iso(addIntervals(a, M(1), 2, BOGOTA))).toBe(iso(bog('2027-03-31T09:00:00')))
    expect(iso(addIntervals(a, M(1), 3, BOGOTA))).toBe(iso(bog('2027-04-30T09:00:00')))
  })

  it('Feb 29 anchor: annual → Feb 28 on common years, Feb 29 again on leap years', () => {
    const a = bog('2028-02-29T10:00:00')
    expect(iso(addIntervals(a, M(12), 1, BOGOTA))).toBe(iso(bog('2029-02-28T10:00:00')))
    expect(iso(addIntervals(a, M(12), 4, BOGOTA))).toBe(iso(bog('2032-02-29T10:00:00')))
  })

  it('custom 4 months from Mar 1 → second period starts Jul 1', () => {
    expect(iso(addIntervals(bog('2027-03-01T00:00:00'), M(4), 1, BOGOTA))).toBe(iso(bog('2027-07-01T00:00:00')))
  })

  it('all canonical frequencies', () => {
    const a = bog('2027-01-15T09:00:00')
    expect(iso(addIntervals(a, { unit: 'WEEK', count: 1 }, 1, BOGOTA))).toBe(iso(bog('2027-01-22T09:00:00')))
    expect(iso(addIntervals(a, M(2), 1, BOGOTA))).toBe(iso(bog('2027-03-15T09:00:00')))
    expect(iso(addIntervals(a, M(3), 1, BOGOTA))).toBe(iso(bog('2027-04-15T09:00:00')))
    expect(iso(addIntervals(a, M(6), 1, BOGOTA))).toBe(iso(bog('2027-07-15T09:00:00')))
    expect(iso(addIntervals(a, M(12), 1, BOGOTA))).toBe(iso(bog('2028-01-15T09:00:00')))
    expect(iso(addIntervals(a, M(24), 1, BOGOTA))).toBe(iso(bog('2029-01-15T09:00:00')))
    expect(iso(addIntervals(a, { unit: 'DAY', count: 10 }, 1, BOGOTA))).toBe(iso(bog('2027-01-25T09:00:00')))
    expect(['WEEKLY', 'MONTHLY', 'BIMONTHLY', 'QUARTERLY', 'SEMIANNUAL', 'ANNUAL', 'BIENNIAL', 'CUSTOM'])
      .toEqual([intervalName({ unit: 'WEEK', count: 1 }), intervalName(M(1)), intervalName(M(2)), intervalName(M(3)), intervalName(M(6)), intervalName(M(12)), intervalName(M(24)), intervalName(M(4))])
  })

  it('15-day trial ends at the same Bogotá wall time; instants are UTC', () => {
    const end = addCalendarDays(bog('2027-03-01T09:00:00'), 15, BOGOTA)
    expect(end.toISOString()).toBe('2027-03-16T14:00:00.000Z')
  })

  it('rejects invalid intervals', () => {
    expect(() => assertInterval({ unit: 'MONTH', count: 0 })).toThrow()
    expect(() => assertInterval({ unit: 'MONTH', count: 1.5 })).toThrow()
    expect(() => assertInterval({ unit: 'YEAR' as never, count: 1 })).toThrow()
    expect(monthlyEquivalentCents(1200, M(12))).toBe(100)
  })
})

describe('planPaidPeriod', () => {
  const trial = { storeId: 'st', startedAt: bog('2027-03-01T09:00:00'), endsAt: bog('2027-03-16T09:00:00') }

  it('payment during trial reserves the full cycle from trial end (free days kept)', () => {
    const d = planPaidPeriod({ sub: sub(), trial, interval: M(12), approvedAt: bog('2027-03-10T12:00:00'), zone: BOGOTA })
    expect(d.kind).toBe('TRIAL_RESERVATION')
    expect(iso(d.periodStart)).toBe(iso(bog('2027-03-16T09:00:00')))
    expect(iso(d.periodEnd)).toBe(iso(bog('2028-03-16T09:00:00')))
  })

  it('after trial expiry the cycle starts at the effective approval (no retroactive charge)', () => {
    const d = planPaidPeriod({ sub: sub(), trial, interval: M(1), approvedAt: bog('2027-03-20T14:00:00'), zone: BOGOTA })
    expect(iso(d.periodStart)).toBe(iso(bog('2027-03-20T14:00:00')))
    expect(iso(d.periodEnd)).toBe(iso(bog('2027-04-20T14:00:00')))
  })

  it('early renewal keeps remaining days and the anchor', () => {
    const s = sub({ paidSeq: 1, anchorAt: bog('2026-12-15T09:00:00'), anchorInterval: M(12), periodsSinceAnchor: 1, coverageEndsAt: bog('2027-12-15T09:00:00') })
    const d = planPaidPeriod({ sub: s, trial: null, interval: M(12), approvedAt: bog('2027-12-01T10:00:00'), zone: BOGOTA })
    expect(d.kind).toBe('EARLY_RENEWAL')
    expect(iso(d.periodEnd)).toBe(iso(bog('2028-12-15T09:00:00')))
  })

  it('late renewal (suspended) starts at approval; suspended time is not charged', () => {
    const s = sub({ paidSeq: 1, anchorAt: bog('2027-01-31T09:00:00'), anchorInterval: M(1), periodsSinceAnchor: 0, coverageEndsAt: bog('2027-01-31T09:00:00') })
    const d = planPaidPeriod({ sub: s, trial: null, interval: M(1), approvedAt: bog('2027-01-31T09:43:00'), zone: BOGOTA })
    expect(d.kind).toBe('REACTIVATION')
    expect(iso(d.periodEnd)).toBe(iso(bog('2027-02-28T09:43:00')))
  })

  it('payment inside commercial grace extends from the current end', () => {
    const s = sub({ paidSeq: 1, graceDays: 3, anchorAt: bog('2027-01-10T09:00:00'), anchorInterval: M(1), periodsSinceAnchor: 1, coverageEndsAt: bog('2027-02-10T09:00:00') })
    const d = planPaidPeriod({ sub: s, trial: null, interval: M(1), approvedAt: bog('2027-02-11T09:00:00'), zone: BOGOTA })
    expect(iso(d.periodStart)).toBe(iso(bog('2027-02-10T09:00:00')))
    expect(iso(d.periodEnd)).toBe(iso(bog('2027-03-10T09:00:00')))
  })

  it('frequency change at term end starts a new anchor at the current end (monthly → annual)', () => {
    const s = sub({ paidSeq: 1, anchorAt: bog('2027-01-31T09:00:00'), anchorInterval: M(1), periodsSinceAnchor: 1, coverageEndsAt: bog('2027-02-28T09:00:00') })
    const d = planPaidPeriod({ sub: s, trial: null, interval: M(12), approvedAt: bog('2027-02-14T09:00:00'), zone: BOGOTA })
    expect(iso(d.periodStart)).toBe(iso(bog('2027-02-28T09:00:00')))
    expect(iso(d.periodEnd)).toBe(iso(bog('2028-02-28T09:00:00')))
  })
})

describe('deriveAccess', () => {
  const trial = { storeId: 'st', startedAt: bog('2027-03-01T09:00:00'), endsAt: bog('2027-03-16T09:00:00') }

  it('trial: allowed until just before the cut-off, blocked at the cut-off with zero debt', () => {
    expect(deriveAccess({ now: new Date(bog('2027-03-16T09:00:00').getTime() - 1), trial, sub: sub(), adminHold: false, zone: BOGOTA }).allowed).toBe(true)
    const a = deriveAccess({ now: bog('2027-03-16T09:00:00'), trial, sub: sub(), adminHold: false, zone: BOGOTA })
    expect(a).toMatchObject({ allowed: false, status: 'TRIAL_EXPIRED', reason: 'TRIAL_EXPIRED' })
  })

  it('admin hold blocks independently of payment; reversal blocks with its own reason', () => {
    const paid = sub({ coverageEndsAt: bog('2028-01-01T00:00:00'), paidSeq: 1 })
    expect(deriveAccess({ now: bog('2027-06-01T00:00:00'), trial: null, sub: paid, adminHold: true, zone: BOGOTA }).reason).toBe('ADMIN_HOLD')
    const rev = withReversedPeriod(paid, { start: bog('2027-01-01T00:00:00'), end: bog('2028-01-01T00:00:00') }, bog('2027-06-01T00:00:00'))
    expect(deriveAccess({ now: bog('2027-06-01T00:00:01'), trial: null, sub: rev, adminHold: false, zone: BOGOTA }).reason).toBe('PAYMENT_REVERSED')
  })

  it('canceled renewal keeps access until the paid end', () => {
    const s = sub({ coverageEndsAt: bog('2027-05-01T00:00:00'), paidSeq: 1, cancelAtPeriodEnd: true })
    expect(deriveAccess({ now: bog('2027-04-30T23:00:00'), trial: null, sub: s, adminHold: false, zone: BOGOTA }).allowed).toBe(true)
    expect(deriveAccess({ now: bog('2027-05-01T00:00:00'), trial: null, sub: s, adminHold: false, zone: BOGOTA }).status).toBe('CANCELED')
  })

  it('withPaidPeriod never shortens coverage', () => {
    const s = sub({ coverageEndsAt: bog('2028-01-01T00:00:00') })
    const d = { kind: 'FIRST' as const, periodStart: bog('2026-01-01T00:00:00'), periodEnd: bog('2026-02-01T00:00:00'), anchorAt: bog('2026-01-01T00:00:00'), anchorInterval: M(1), periodsSinceAnchor: 1 }
    expect(iso(withPaidPeriod(s, d, price(M(1))).coverageEndsAt)).toBe(iso(bog('2028-01-01T00:00:00')))
  })
})

describe('permit claims', () => {
  const settings = { offlineMaxSeconds: 7 * 86400, refreshSeconds: 3600, openOrdersGraceSeconds: 7200 }
  const base = { issuer: 'i', storeId: 's', installationId: 'i1', seq: 1, mode: 'ENFORCE' as const, plan: { code: null, limits: {}, features: [] } }

  it('expires at min(coverage end, now + 7 days): offline tolerance never extends a lapsed subscription', () => {
    const now = bog('2027-01-29T09:00:00')
    const access = { allowed: true, status: 'ACTIVE' as const, reason: null, entitledUntil: bog('2027-01-31T09:00:00'), trialEndsAt: null, coverageEndsAt: bog('2027-01-31T09:00:00') }
    const c = buildPermitClaims({ ...base, now, access, settings })
    expect(c.exp * 1000).toBe(bog('2027-01-31T09:00:00').getTime())
    const far = buildPermitClaims({ ...base, now, access: { ...access, entitledUntil: bog('2027-12-31T00:00:00') }, settings })
    expect(far.exp * 1000).toBe(now.getTime() + 7 * 86400_000)
  })

  it('trial permit expires no later than trialEndsAt', () => {
    const now = bog('2027-03-14T09:00:00')
    const access = { allowed: true, status: 'TRIALING' as const, reason: null, entitledUntil: bog('2027-03-16T09:00:00'), trialEndsAt: bog('2027-03-16T09:00:00'), coverageEndsAt: null }
    expect(buildPermitClaims({ ...base, now, access, settings }).exp * 1000).toBe(bog('2027-03-16T09:00:00').getTime())
  })
})

describe('payment status rules', () => {
  it('final statuses never regress; approval wins over late declines', () => {
    expect(canTransitionTx('APPROVED', 'PENDING')).toBe(false)
    expect(canTransitionTx('DECLINED', 'APPROVED')).toBe(false)
    expect(canTransitionTx('APPROVED', 'VOIDED')).toBe(true)
    expect(mergeAttemptStatus('APPROVED', 'DECLINED')).toBe('APPROVED')
    expect(mergeAttemptStatus('DECLINED', 'APPROVED')).toBe('APPROVED')
    expect(mergeAttemptStatus('CREATED', 'PENDING')).toBe('PENDING')
    // Several transactions in one link: the set decides, not the order.
    for (const refused of ['DECLINED', 'ERROR', 'VOIDED'] as const) {
      expect(mergeAttemptStatus(refused, 'PENDING', [refused])).toBe('PENDING')
      expect(mergeAttemptStatus('PENDING', refused, ['PENDING'])).toBe('PENDING')
      expect(mergeAttemptStatus('APPROVED', refused, ['APPROVED'])).toBe('APPROVED')
    }
    expect(mergeAttemptStatus('DECLINED', 'ERROR', ['DECLINED'])).toBe(mergeAttemptStatus('ERROR', 'DECLINED', ['ERROR']))
    expect(mergeAttemptStatus('EXPIRED', 'PENDING')).toBe('PENDING')
    expect(mergeAttemptStatus('APPROVED', 'VOIDED')).toBe('VOIDED')
    expect(mergeAttemptStatus('UNKNOWN', 'DECLINED', ['PENDING'])).toBe('UNKNOWN')
  })
})
