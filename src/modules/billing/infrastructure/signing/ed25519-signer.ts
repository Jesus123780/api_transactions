import { createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { signJws } from '../../../../shared/crypto/jws'
import { type PermitClaims } from '../../domain/entitlement'
import { type EntitlementSigner } from '../../application/ports/services'

/**
 * Ed25519 (JWS EdDSA) signer for POS permits. Key rotation: publish the previous public keys in the JWKS
 * (ENTITLEMENT_PREVIOUS_JWKS_PATH) while POS installations still trust them; `kid` selects the key.
 * A KMS-backed signer can replace this adapter without touching use cases.
 */
export class Ed25519EntitlementSigner implements EntitlementSigner {
  private readonly publicKey: KeyObject

  constructor (private readonly privateKey: KeyObject, private readonly kid: string, private readonly previousJwks: Array<Record<string, unknown>> = []) {
    if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('entitlement signing key must be Ed25519')
    this.publicKey = createPublicKey(privateKey)
  }

  static fromFiles (keyPath: string, kid: string, previousJwksPath?: string): Ed25519EntitlementSigner {
    const key = createPrivateKey(readFileSync(keyPath, 'utf8'))
    const previous = previousJwksPath !== undefined && previousJwksPath !== ''
      ? (JSON.parse(readFileSync(previousJwksPath, 'utf8')) as { keys: Array<Record<string, unknown>> }).keys
      : []
    return new Ed25519EntitlementSigner(key, kid, previous)
  }

  sign (claims: PermitClaims): string {
    return signJws({ alg: 'EdDSA', typ: 'pos-entitlement+jwt', kid: this.kid }, claims, this.privateKey)
  }

  jwks (): { keys: Array<Record<string, unknown>> } {
    const current = { ...(this.publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: this.kid, alg: 'EdDSA', use: 'sig' }
    return { keys: [current, ...this.previousJwks.filter(k => k.kid !== this.kid)] }
  }
}
