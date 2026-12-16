import { createHmac, createPublicKey, sign, timingSafeEqual, verify, type KeyObject } from 'node:crypto'

/** Minimal compact JWS (RFC 7515) for EdDSA (Ed25519), RS256 and HS256. No "none", no algorithm switching. */
export type JwsAlg = 'EdDSA' | 'RS256' | 'HS256'

export interface JwsHeader { alg: JwsAlg, typ?: string, kid?: string }

export class JwsError extends Error {}

const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url')

export const signJws = (header: JwsHeader, payload: object, key: KeyObject | Buffer): string => {
  const input = `${b64(header)}.${b64(payload)}`
  let sig: Buffer
  if (header.alg === 'HS256') {
    if (!Buffer.isBuffer(key)) throw new JwsError('HS256 requires a secret')
    sig = createHmac('sha256', key).update(input).digest()
  } else if (header.alg === 'EdDSA') {
    sig = sign(null, Buffer.from(input), key as KeyObject)
  } else {
    sig = sign('RSA-SHA256', Buffer.from(input), key as KeyObject)
  }
  return `${input}.${sig.toString('base64url')}`
}

export interface DecodedJws { header: JwsHeader, payload: Record<string, unknown>, input: string, signature: Buffer }

export const decodeJws = (token: string): DecodedJws => {
  if (typeof token !== 'string' || token.length > 16384) throw new JwsError('malformed token')
  const parts = token.split('.')
  if (parts.length !== 3) throw new JwsError('malformed token')
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as JwsHeader
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<string, unknown>
    if (payload === null || typeof payload !== 'object') throw new JwsError('malformed payload')
    return { header, payload, input: `${parts[0]}.${parts[1]}`, signature: Buffer.from(parts[2], 'base64url') }
  } catch {
    throw new JwsError('malformed token')
  }
}

/** Verifies signature with the expected algorithm only (prevents alg confusion). */
export const verifyJws = (token: string, expectedAlg: JwsAlg, key: KeyObject | Buffer): DecodedJws => {
  const d = decodeJws(token)
  if (d.header.alg !== expectedAlg) throw new JwsError('unexpected algorithm')
  let ok: boolean
  if (expectedAlg === 'HS256') {
    const expected = createHmac('sha256', key as Buffer).update(d.input).digest()
    ok = expected.length === d.signature.length && timingSafeEqual(expected, d.signature)
  } else if (expectedAlg === 'EdDSA') {
    ok = verify(null, Buffer.from(d.input), key as KeyObject, d.signature)
  } else {
    ok = verify('RSA-SHA256', Buffer.from(d.input), key as KeyObject, d.signature)
  }
  if (!ok) throw new JwsError('invalid signature')
  return d
}

export interface TimeClaimsOptions { nowSeconds: number, maxLifetimeSeconds: number, skewSeconds?: number }

/** Validates iat/exp; rejects tokens with excessive lifetime. */
export const checkTimeClaims = (p: Record<string, unknown>, o: TimeClaimsOptions): void => {
  const skew = o.skewSeconds ?? 60
  const iat = p.iat
  const exp = p.exp
  if (typeof iat !== 'number' || typeof exp !== 'number') throw new JwsError('missing iat/exp')
  if (iat > o.nowSeconds + skew) throw new JwsError('token issued in the future')
  if (exp <= o.nowSeconds - skew) throw new JwsError('token expired')
  if (exp - iat > o.maxLifetimeSeconds) throw new JwsError('token lifetime too long')
}

/** Parses an Ed25519 public key given as PEM (SPKI) or as a JWK JSON string. */
export const parseEd25519PublicKey = (value: string): KeyObject => {
  let key: KeyObject
  try {
    key = value.trim().startsWith('{')
      ? createPublicKey({ key: JSON.parse(value), format: 'jwk' })
      : createPublicKey(value)
  } catch {
    throw new JwsError('invalid public key')
  }
  if (key.asymmetricKeyType !== 'ed25519') throw new JwsError('public key must be Ed25519')
  return key
}
