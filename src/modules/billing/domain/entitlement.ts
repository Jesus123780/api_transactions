import { addSeconds, minDate } from './calendar'
import { type AccessDecision, type BlockReason, type SubscriptionStatus } from './subscription'

export type EnforcementMode = 'OBSERVE' | 'ENFORCE'

export interface OperationSettings {
  /** Max time a terminal may operate without re-verifying with the cloud (approved: 7 days). */
  offlineMaxSeconds: number
  /** How often the POS should refresh while online. */
  refreshSeconds: number
  /** Window to finish orders opened before the cut-off (approved: 2 hours). */
  openOrdersGraceSeconds: number
}

/**
 * Signed operation permit consumed by the POS. Contains only the minimum authorization.
 * `exp` = min(entitledUntil, iat + offlineMax): the offline tolerance can never extend a lapsed subscription.
 */
export interface PermitClaims {
  typ: 'pos-entitlement'
  v: 1
  iss: string
  aud: 'pos'
  sub: string
  ins: string
  seq: number
  iat: number
  nbf: number
  exp: number
  mode: EnforcementMode
  allowed: boolean
  status: SubscriptionStatus
  reason: BlockReason | null
  entitledUntil: string | null
  trialEndsAt: string | null
  coverageEndsAt: string | null
  refreshAfter: string
  offlineUntil: string
  openOrdersGraceSeconds: number
  plan: { code: string | null, limits: Record<string, unknown>, features: string[] }
}

const sec = (d: Date): number => Math.floor(d.getTime() / 1000)
const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString())

export const buildPermitClaims = (input: {
  issuer: string
  storeId: string
  installationId: string
  seq: number
  now: Date
  access: AccessDecision
  mode: EnforcementMode
  settings: OperationSettings
  plan: { code: string | null, limits: Record<string, unknown>, features: string[] }
}): PermitClaims => {
  const { now, access, settings } = input
  const offlineLimit = addSeconds(now, settings.offlineMaxSeconds)
  const offlineUntil = access.allowed && access.entitledUntil !== null
    ? (minDate(access.entitledUntil, offlineLimit) ?? offlineLimit)
    : offlineLimit
  return {
    typ: 'pos-entitlement',
    v: 1,
    iss: input.issuer,
    aud: 'pos',
    sub: input.storeId,
    ins: input.installationId,
    seq: input.seq,
    iat: sec(now),
    nbf: sec(now) - 60,
    exp: sec(offlineUntil),
    mode: input.mode,
    allowed: access.allowed,
    status: access.status,
    reason: access.reason,
    entitledUntil: iso(access.entitledUntil),
    trialEndsAt: iso(access.trialEndsAt),
    coverageEndsAt: iso(access.coverageEndsAt),
    refreshAfter: addSeconds(now, settings.refreshSeconds).toISOString(),
    offlineUntil: offlineUntil.toISOString(),
    openOrdersGraceSeconds: settings.openOrdersGraceSeconds,
    plan: input.plan
  }
}
