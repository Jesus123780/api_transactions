import { DomainError } from './errors'

export type IntervalUnit = 'DAY' | 'WEEK' | 'MONTH'

/** Canonical billing interval: unit + positive integer count. Every frequency (weekly, annual, custom…) is data. */
export interface BillingInterval { unit: IntervalUnit, count: number }

export const INTERVAL_UNITS: readonly IntervalUnit[] = ['DAY', 'WEEK', 'MONTH']

/** Max length of a single paid period (e.g. 10 years); guards against data entry mistakes. */
const MAX_DAYS = 3660

export const assertInterval = (i: BillingInterval): BillingInterval => {
  if (!INTERVAL_UNITS.includes(i.unit)) throw new DomainError('INVALID_INTERVAL', 'unknown interval unit')
  if (!Number.isInteger(i.count) || i.count <= 0) throw new DomainError('INVALID_INTERVAL', 'interval count must be a positive integer')
  const days = i.unit === 'DAY' ? i.count : i.unit === 'WEEK' ? i.count * 7 : i.count * 31
  if (days > MAX_DAYS) throw new DomainError('INVALID_INTERVAL', 'interval too long')
  return i
}

export const sameInterval = (a: BillingInterval, b: BillingInterval): boolean => a.unit === b.unit && a.count === b.count

/** Display name only; never used for business rules. */
export const intervalName = (i: BillingInterval): string => {
  if (i.unit === 'WEEK' && i.count === 1) return 'WEEKLY'
  if (i.unit === 'MONTH') {
    const names: Record<number, string> = { 1: 'MONTHLY', 2: 'BIMONTHLY', 3: 'QUARTERLY', 6: 'SEMIANNUAL', 12: 'ANNUAL', 24: 'BIENNIAL' }
    if (names[i.count] !== undefined) return names[i.count]
  }
  return 'CUSTOM'
}

/**
 * Informative monthly equivalent in cents (rounded). Never used to charge.
 * Uses average month lengths: 1 month = 30.436875 days = 4.348125 weeks.
 */
export const monthlyEquivalentCents = (amountCents: number, i: BillingInterval): number => {
  const months = i.unit === 'MONTH' ? i.count : i.unit === 'WEEK' ? (i.count * 7) / 30.436875 : i.count / 30.436875
  return Math.round(amountCents / months)
}
