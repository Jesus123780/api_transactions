import { checkTimeClaims, parseEd25519PublicKey, verifyJws } from '../../../../shared/crypto/jws'
import { type DeviceSignatureVerifier } from '../../application/ports/services'

/** EdDSA (Ed25519) verification of installation-signed tokens and enrollment proofs. */
export class Ed25519DeviceVerifier implements DeviceSignatureVerifier {
  normalizePublicKey (value: string): string {
    return parseEd25519PublicKey(value).export({ type: 'spki', format: 'pem' }).toString()
  }

  verify (token: string, publicKeyPem: string, nowSeconds: number, maxLifetimeSeconds: number): Record<string, unknown> {
    const { payload } = verifyJws(token, 'EdDSA', parseEd25519PublicKey(publicKeyPem))
    checkTimeClaims(payload, { nowSeconds, maxLifetimeSeconds })
    return payload
  }
}
