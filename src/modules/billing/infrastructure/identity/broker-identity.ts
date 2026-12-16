import { createPublicKey, randomUUID, type KeyObject } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { checkTimeClaims, signJws, verifyJws } from '../../../../shared/crypto/jws'
import { type LinkScope, type OwnerPrincipal } from '../../domain/owner-access'
import { type Clock, type ExternalIdentity, type IdentityAssertionVerifier, type OwnerSessionPort, type PortalLinkClaims } from '../../application/ports/services'

/**
 * Adapter for auth-broker-service assertions (RS256, ≤ 60 s, one-use jti, aud = installation id or the
 * portal audience). Google is behind the broker; this adapter only knows "an external IdP".
 * Another IdP = another IdentityAssertionVerifier implementation.
 */
export class BrokerAssertionVerifier implements IdentityAssertionVerifier {
  constructor (private readonly issuer: string, private readonly publicKey: KeyObject, private readonly clock: Clock) {
    if (publicKey.asymmetricKeyType !== 'rsa') throw new Error('broker public key must be RSA')
  }

  static fromFile (issuer: string, path: string, clock: Clock): BrokerAssertionVerifier {
    return new BrokerAssertionVerifier(issuer, createPublicKey(readFileSync(path, 'utf8')), clock)
  }

  verify (assertion: string, expectedAudience: string): ExternalIdentity {
    const { payload: p } = verifyJws(assertion, 'RS256', this.publicKey)
    checkTimeClaims(p, { nowSeconds: Math.floor(this.clock.now().getTime() / 1000), maxLifetimeSeconds: 300, skewSeconds: 30 })
    if (p.iss !== this.issuer) throw new Error('unexpected issuer')
    if (p.aud !== expectedAudience) throw new Error('unexpected audience')
    if (typeof p.sub !== 'string' || p.sub === '' || typeof p.jti !== 'string') throw new Error('missing subject')
    return {
      issuer: p.iss,
      subject: p.sub,
      email: typeof p.email === 'string' ? p.email.toLowerCase() : null,
      emailVerified: p.email_verified === true,
      tokenId: p.jti,
      expiresAt: new Date((p.exp as number) * 1000)
    }
  }
}

const SESSION_AUD = 'billing-owner'
const LINK_AUD = 'billing-portal-link'
const LINK_TTL_SECONDS = 300
const UUID_RE = /^[0-9a-f-]{36}$/i
const isLinkScope = (v: unknown): v is LinkScope => v === 'PAY' || v === 'MANAGE'

/**
 * Short HS256 owner sessions and portal-link codes issued by billing. Both use the same secret but
 * different audiences, so a link code is never accepted as a session and vice versa.
 */
export class HmacOwnerSessions implements OwnerSessionPort {
  private readonly secret: Buffer

  constructor (secret: string, private readonly ttlSeconds: number, private readonly issuer: string, private readonly clock: Clock) {
    if (secret.length < 32) throw new Error('owner session secret too short')
    this.secret = Buffer.from(secret, 'utf8')
  }

  private nowSeconds (): number { return Math.floor(this.clock.now().getTime() / 1000) }

  issue (ownerId: string, restriction?: { storeId: string, scope: LinkScope }): { token: string, expiresAt: Date } {
    const now = this.nowSeconds()
    const exp = now + this.ttlSeconds
    const claims = { iss: this.issuer, aud: SESSION_AUD, sub: ownerId, iat: now, exp, scp: restriction?.scope ?? 'FULL', ...(restriction !== undefined ? { sid: restriction.storeId } : {}) }
    return { token: signJws({ alg: 'HS256', typ: 'JWT' }, claims, this.secret), expiresAt: new Date(exp * 1000) }
  }

  verify (token: string): OwnerPrincipal {
    const { payload } = verifyJws(token, 'HS256', this.secret)
    checkTimeClaims(payload, { nowSeconds: this.nowSeconds(), maxLifetimeSeconds: this.ttlSeconds + 1 })
    if (payload.iss !== this.issuer || payload.aud !== SESSION_AUD || typeof payload.sub !== 'string') throw new Error('invalid session')
    // Sessions issued before scopes existed carry no `scp`: they were IdP sessions (FULL).
    const scope = payload.scp === undefined ? 'FULL' : payload.scp
    if (scope === 'FULL') {
      if (payload.sid !== undefined) throw new Error('invalid session')
      return { ownerId: payload.sub, storeId: null, scope }
    }
    if (!isLinkScope(scope) || typeof payload.sid !== 'string') throw new Error('invalid session')
    return { ownerId: payload.sub, storeId: payload.sid, scope }
  }

  issuePortalLink (c: { ownerId: string, storeId: string, installationId: string, scope: LinkScope }): { code: string, tokenId: string, expiresAt: Date } {
    const now = this.nowSeconds()
    const exp = now + LINK_TTL_SECONDS
    const tokenId = randomUUID()
    const code = signJws({ alg: 'HS256', typ: 'JWT' }, { iss: this.issuer, aud: LINK_AUD, sub: c.ownerId, sid: c.storeId, ins: c.installationId, scp: c.scope, jti: tokenId, iat: now, exp }, this.secret)
    return { code, tokenId, expiresAt: new Date(exp * 1000) }
  }

  verifyPortalLink (code: string): PortalLinkClaims {
    const { payload: p } = verifyJws(code, 'HS256', this.secret)
    checkTimeClaims(p, { nowSeconds: this.nowSeconds(), maxLifetimeSeconds: LINK_TTL_SECONDS + 1, skewSeconds: 30 })
    if (p.iss !== this.issuer || p.aud !== LINK_AUD || typeof p.sub !== 'string' || typeof p.jti !== 'string' ||
      typeof p.sid !== 'string' || !UUID_RE.test(p.sid) || typeof p.ins !== 'string' || !isLinkScope(p.scp) || typeof p.exp !== 'number') {
      throw new Error('invalid portal link')
    }
    return { ownerId: p.sub, storeId: p.sid, installationId: p.ins, scope: p.scp, tokenId: p.jti, expiresAt: new Date(p.exp * 1000) }
  }
}
