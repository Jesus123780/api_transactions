import { DateTime } from 'luxon'
import { type BillingInterval, assertInterval } from './interval'

/**
 * Calendar arithmetic in the business time zone (America/Bogota by default).
 * Instants are UTC Dates; boundaries are computed on local wall time.
 *
 * Periods are always computed FROM THE ANCHOR (anchor + n·interval), never by adding
 * one interval to the previous end. That keeps the anchor day: Jan 31 → Feb 28 → Mar 31.
 * Months/years are never converted to fixed blocks of days.
 */
export const addIntervals = (anchor: Date, interval: BillingInterval, n: number, zone: string): Date => {
  assertInterval(interval)
  if (!Number.isInteger(n) || n < 0) throw new RangeError('n must be a non-negative integer')
  const local = DateTime.fromJSDate(anchor, { zone })
  if (!local.isValid) throw new RangeError(`invalid zone or date: ${zone}`)
  const amount = interval.count * n
  // luxon clamps to the last valid day of the target month (Jan 31 + 1 month = Feb 28/29).
  const shifted = interval.unit === 'MONTH'
    ? local.plus({ months: amount })
    : interval.unit === 'WEEK' ? local.plus({ weeks: amount }) : local.plus({ days: amount })
  return shifted.toUTC().toJSDate()
}

export const addCalendarDays = (instant: Date, days: number, zone: string): Date =>
  DateTime.fromJSDate(instant, { zone }).plus({ days }).toUTC().toJSDate()

export const addSeconds = (instant: Date, seconds: number): Date => new Date(instant.getTime() + seconds * 1000)

export const maxDate = (...dates: Array<Date | null | undefined>): Date | null => {
  let max: Date | null = null
  for (const d of dates) if (d != null && (max === null || d.getTime() > max.getTime())) max = d
  return max
}

export const minDate = (...dates: Array<Date | null | undefined>): Date | null => {
  let min: Date | null = null
  for (const d of dates) if (d != null && (min === null || d.getTime() < min.getTime())) min = d
  return min
}
