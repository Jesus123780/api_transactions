import { createPublicKey, type KeyObject } from 'node:crypto'
import { verifyJws } from '../../../shared/crypto/jws'
import { type PermitClaims } from '../domain/entitlement'

/**
 * Reference implementation of the POS side of the permit contract (docs/billing/POS-CONTRACT.md).
 * It has no dependency on billing internals beyond the claim types, so the POS can port it as is.
 * The POS must enforce the decision in its backend (GraphQL/REST), not only in the UI.
 */

export type PosState =
  | 'TRIALING' | 'ACTIVE' | 'PAST_DUE'
  | 'BLOCKED_TRIAL_EXPIRED' | 'BLOCKED_UNPAID' | 'BLOCKED_PAYMENT_REVERSED' | 'BLOCKED_CANCELED' | 'BLOCKED_ADMIN' | 'BLOCKED_NO_LICENSE'
  /** Technical: could not re-verify with the cloud within the offline window. Not a debt. */
  | 'LICENSE_UNVERIFIED'

export type PosAction =
  | 'SELL' | 'CREATE_ORDER' | 'OPEN_TABLE' | 'ADD_ITEMS_TO_ORDER' | 'CREATE_PRODUCT' | 'FINISH_OPEN_ORDER'
  | 'CLOSE_CASH' | 'OPEN_CASH' | 'READ_HISTORY' | 'EXPORT' | 'AUTHORIZED_REFUND' | 'RENEW_SUBSCRIPTION' | 'SUPPORT'

export interface PosDecision {
  state: PosState
  /** True when the store may run new commercial operations (before applying OBSERVE mode). */
  commercialAllowed: boolean
  /** OBSERVE: never block, only report would-block metrics. */
  enforced: boolean
  /** Instant from which commercial operations are blocked (null if no permit). */
  cutoffAt: Date | null
  shouldRefreshNow: boolean
  can: (action: PosAction, ctx?: { orderOpenedAt?: Date }) => boolean
}

const ALWAYS: ReadonlySet<PosAction> = new Set(['CLOSE_CASH', 'READ_HISTORY', 'EXPORT', 'AUTHORIZED_REFUND', 'RENEW_SUBSCRIPTION', 'SUPPORT'])

export class PermitRejectedError extends Error {}

export interface StoredPermit { token: string, claims: PermitClaims, maxTrustedTimeMs: number }

/** Keeps the last accepted permit and the highest trusted time (anti clock rollback). */
export class PosPermitStore {
  private current: StoredPermit | null = null

  constructor (private readonly expected: { storeId: string, installationId: string, issuer: string }) {}

  get permit (): StoredPermit | null { return this.current }

  /** Verifies and stores a permit. Older responses (lower seq, or same seq and older iat) are ignored. */
  accept (token: string, jwks: { keys: Array<Record<string, unknown>> }, localNow: Date): 'ACCEPTED' | 'IGNORED_OLDER' {
    const header = JSON.parse(Buffer.from(token.split('.')[0] ?? '', 'base64url').toString('utf8')) as { kid?: string, alg?: string, typ?: string }
    const jwk = jwks.keys.find(k => k.kid === header.kid)
    if (jwk === undefined) throw new PermitRejectedError('unknown key id')
    let key: KeyObject
    try { key = createPublicKey({ key: jwk as never, format: 'jwk' }) } catch { throw new PermitRejectedError('invalid key') }
    let claims: PermitClaims
    try { claims = verifyJws(token, 'EdDSA', key).payload as unknown as PermitClaims } catch { throw new PermitRejectedError('invalid signature') }
    if (claims.typ !== 'pos-entitlement' || claims.aud !== 'pos' || claims.iss !== this.expected.issuer) throw new PermitRejectedError('unexpected permit')
    if (claims.sub !== this.expected.storeId || claims.ins !== this.expected.installationId) throw new PermitRejectedError('permit for another store/installation')
    const cur = this.current
    if (cur !== null && (claims.seq < cur.claims.seq || (claims.seq === cur.claims.seq && claims.iat < cur.claims.iat))) return 'IGNORED_OLDER'
    const maxTrusted = Math.max(cur?.maxTrustedTimeMs ?? 0, claims.iat * 1000, localNow.getTime())
    this.current = { token, claims, maxTrustedTimeMs: maxTrusted }
    return 'ACCEPTED'
  }

  /** Time used for decisions: the local clock can move forward, never behind the highest trusted instant. */
  trustedNow (localNow: Date): Date {
    const max = this.current?.maxTrustedTimeMs ?? 0
    if (localNow.getTime() > max && this.current !== null) this.current = { ...this.current, maxTrustedTimeMs: localNow.getTime() }
    return new Date(Math.max(localNow.getTime(), max))
  }
}

const blockedState = (c: PermitClaims): PosState => {
  switch (c.reason) {
    case 'ADMIN_HOLD': return 'BLOCKED_ADMIN'
    case 'PAYMENT_REVERSED': return 'BLOCKED_PAYMENT_REVERSED'
    case 'CANCELED': return 'BLOCKED_CANCELED'
    case 'TRIAL_EXPIRED': return 'BLOCKED_TRIAL_EXPIRED'
    case 'NO_TRIAL': return 'BLOCKED_NO_LICENSE'
    default: return 'BLOCKED_UNPAID'
  }
}

export const evaluatePermit = (stored: StoredPermit | null, now: Date): PosDecision => {
  if (stored === null) {
    return { state: 'BLOCKED_NO_LICENSE', commercialAllowed: false, enforced: true, cutoffAt: null, shouldRefreshNow: true, can: a => ALWAYS.has(a) }
  }
  const c = stored.claims
  const t = now.getTime()
  const entitledUntil = c.entitledUntil !== null ? Date.parse(c.entitledUntil) : null
  const offlineUntil = Date.parse(c.offlineUntil)
  let state: PosState
  let cutoff: number | null
  if (!c.allowed) {
    state = blockedState(c)
    cutoff = c.iat * 1000
  } else if (entitledUntil === null || t >= entitledUntil) {
    // Commercial cut-off reached using data the POS already has (works offline).
    state = c.coverageEndsAt === null ? 'BLOCKED_TRIAL_EXPIRED' : 'BLOCKED_UNPAID'
    cutoff = entitledUntil
  } else if (t >= offlineUntil) {
    state = 'LICENSE_UNVERIFIED'
    cutoff = offlineUntil
  } else {
    state = c.status === 'TRIALING' ? 'TRIALING' : c.status === 'PAST_DUE' ? 'PAST_DUE' : 'ACTIVE'
    cutoff = null
  }
  const commercialAllowed = cutoff === null
  const enforced = c.mode === 'ENFORCE'
  const graceMs = c.openOrdersGraceSeconds * 1000
  const can = (action: PosAction, ctx?: { orderOpenedAt?: Date }): boolean => {
    if (ALWAYS.has(action)) return true
    if (commercialAllowed || !enforced) return true
    if (action === 'FINISH_OPEN_ORDER' || action === 'ADD_ITEMS_TO_ORDER') {
      // Orders opened before the cut-off may be finished within the configured window (approved: 2 h).
      // Adding items is allowed only to those orders, never new products to the catalog.
      const opened = ctx?.orderOpenedAt?.getTime()
      return cutoff !== null && opened !== undefined && opened < cutoff && t < cutoff + graceMs
    }
    // SELL, CREATE_ORDER, OPEN_TABLE, CREATE_PRODUCT, OPEN_CASH are blocked.
    return false
  }
  return { state, commercialAllowed, enforced, cutoffAt: cutoff === null ? null : new Date(cutoff), shouldRefreshNow: t >= Date.parse(c.refreshAfter) || !commercialAllowed, can }
}
