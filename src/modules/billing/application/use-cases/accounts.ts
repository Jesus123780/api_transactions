import { DomainError } from '../../domain/errors'
import { type LinkScope, type OwnerPermission, type OwnerPrincipal, principalCoversStore, scopeAllows } from '../../domain/owner-access'
import { type BillingDeps } from '../context'
import { type InstallationRecord, type OwnerRecord, type StoreRecord, type Tx } from '../ports/repositories'
import { type ExternalIdentity } from '../ports/services'
import { type Product } from '../../domain/product'
import { resolvePlanFor } from './plan-resolution'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export class AuthenticationError extends Error {}

export interface EnrollInput {
  assertion: string
  installationId: string
  devicePublicKey: string
  deviceProof: string
  store: { storeId: string } | { localStoreId: string, name: string }
  /** Application of the installation. Defaults to POS (existing clients do not send it). */
  product?: Product
}

/** Owners, stores and devices. Ownership is proven by the external identity, never by local ids. */
export class AccountService {
  constructor (private readonly d: BillingDeps) {}

  private async verifyIdentity (assertion: string, audience: string): Promise<ExternalIdentity> {
    let identity: ExternalIdentity
    try {
      identity = this.d.identity.verify(assertion, audience)
    } catch {
      throw new AuthenticationError('invalid identity assertion')
    }
    if (!identity.emailVerified) throw new AuthenticationError('identity email not verified')
    // Identity assertions are one-use (replay protection).
    if (!await this.d.repo.consumeTokenId(`idp:${identity.tokenId}`, identity.expiresAt)) throw new AuthenticationError('assertion already used')
    return identity
  }

  private async upsertOwner (identity: ExternalIdentity, tx: Tx): Promise<OwnerRecord> {
    const existing = await this.d.repo.findOwnerByIdentity(identity.issuer, identity.subject, tx)
    if (existing !== null) {
      if (existing.email !== identity.email) await this.d.repo.updateOwnerEmail(existing.id, identity.email, tx)
      return existing
    }
    return await this.d.repo.createOwner({ identityIssuer: identity.issuer, identitySubject: identity.subject, email: identity.email }, tx)
  }

  /** Exchanges a one-use broker assertion (audience = portal) for a short owner session. */
  async startOwnerSession (assertion: string): Promise<{ token: string, expiresAt: Date, ownerId: string }> {
    const identity = await this.verifyIdentity(assertion, this.d.config.portalAudience)
    const owner = await this.d.uow.run(async tx => {
      const o = await this.upsertOwner(identity, tx)
      await this.d.repo.audit({ actorType: 'OWNER', actorId: o.id, action: 'owner.session_started', subjectType: 'owner', subjectId: o.id }, tx)
      return o
    })
    const s = this.d.sessions.issue(owner.id)
    return { ...s, ownerId: owner.id }
  }

  authenticateOwner (token: string): OwnerPrincipal {
    try {
      return this.d.sessions.verify(token)
    } catch {
      throw new AuthenticationError('invalid owner session')
    }
  }

  /**
   * Store-level authorization for owner sessions: the store must belong to the owner, be covered by
   * the session (link sessions are bound to one store) and the scope must allow the action.
   * A store outside the session answers 404, like a foreign store (no enumeration).
   */
  async authorizeStore (p: OwnerPrincipal, storeId: string, need: OwnerPermission): Promise<StoreRecord> {
    if (!principalCoversStore(p, storeId)) throw new DomainError('STORE_NOT_FOUND', 'store not found')
    const store = await this.requireOwnedStore(p.ownerId, storeId)
    if (!scopeAllows(p.scope, need)) throw new DomainError('FORBIDDEN', 'this session does not allow this action')
    return store
  }

  /**
   * An enrolled register asks for a one-use link (5 min) that opens the owner portal for its store.
   * The register's local roles decide who may ask for MANAGE; the server bounds it to that store.
   */
  async issuePortalLink (installation: InstallationRecord, scope: LinkScope): Promise<{ code: string, url: string | null, expiresAt: Date, scope: LinkScope }> {
    const store = await this.d.repo.findStore(installation.storeId)
    if (store === null) throw new DomainError('STORE_NOT_FOUND', 'store not found')
    const link = this.d.sessions.issuePortalLink({ ownerId: store.ownerId, storeId: store.id, installationId: installation.installationId, scope })
    await this.d.repo.audit({ actorType: 'DEVICE', actorId: installation.installationId, action: 'owner.portal_link_issued', subjectType: 'store', subjectId: store.id, data: { scope, linkId: link.tokenId } })
    const base = this.d.config.portalUrl ?? null
    return { code: link.code, url: base !== null && base !== '' ? `${base}#link=${encodeURIComponent(link.code)}` : null, expiresAt: link.expiresAt, scope }
  }

  /** Exchanges a portal link once for an owner session bound to the link's store and scope. */
  async exchangePortalLink (code: string): Promise<{ token: string, expiresAt: Date, ownerId: string, storeId: string, scope: LinkScope }> {
    let claims
    try {
      claims = this.d.sessions.verifyPortalLink(code)
    } catch {
      throw new AuthenticationError('invalid portal link')
    }
    if (!await this.d.repo.consumeTokenId(`link:${claims.tokenId}`, claims.expiresAt)) throw new AuthenticationError('portal link already used')
    // The register must still be active in that store, and the store must still belong to the owner.
    const [installation, store] = await Promise.all([this.d.repo.findInstallation(claims.installationId), this.d.repo.findStore(claims.storeId)])
    if (installation === null || installation.status !== 'ACTIVE' || installation.storeId !== claims.storeId || store === null || store.ownerId !== claims.ownerId) {
      throw new AuthenticationError('portal link no longer valid')
    }
    await this.d.repo.audit({ actorType: 'OWNER', actorId: claims.ownerId, action: 'owner.session_started', subjectType: 'store', subjectId: claims.storeId, data: { via: 'portal_link', scope: claims.scope, installationId: claims.installationId, linkId: claims.tokenId } })
    const session = this.d.sessions.issue(claims.ownerId, { storeId: claims.storeId, scope: claims.scope })
    return { ...session, ownerId: claims.ownerId, storeId: claims.storeId, scope: claims.scope }
  }

  async requireOwnedStore (ownerId: string, storeId: string): Promise<StoreRecord> {
    const store = await this.d.repo.findStore(storeId)
    // Same answer for "missing" and "not yours": no store enumeration across owners.
    if (store === null || store.ownerId !== ownerId) throw new DomainError('STORE_NOT_FOUND', 'store not found')
    return store
  }

  async listStores (ownerId: string): Promise<StoreRecord[]> {
    return await this.d.repo.listStoresByOwner(ownerId)
  }

  /**
   * Binds an installation (device key) to a store owned by the authenticated owner.
   * The broker assertion audience must be the installation id; the device proves possession of its key.
   */
  async enrollInstallation (input: EnrollInput): Promise<{ ownerId: string, storeId: string, installationId: string }> {
    if (!UUID.test(input.installationId)) throw new DomainError('VALIDATION', 'installationId must be a UUID')
    let publicKeyPem: string
    try {
      publicKeyPem = this.d.deviceSignatures.normalizePublicKey(input.devicePublicKey)
    } catch {
      throw new DomainError('VALIDATION', 'devicePublicKey must be an Ed25519 key')
    }
    const identity = await this.verifyIdentity(input.assertion, input.installationId)

    const nowS = Math.floor(this.d.clock.now().getTime() / 1000)
    let p: Record<string, unknown>
    try {
      p = this.d.deviceSignatures.verify(input.deviceProof, publicKeyPem, nowS, 300)
    } catch {
      throw new AuthenticationError('invalid device proof')
    }
    if (p.iss !== input.installationId || p.aud !== 'billing-enroll' || p.sub !== identity.subject || typeof p.jti !== 'string') {
      throw new AuthenticationError('invalid device proof claims')
    }
    if (!await this.d.repo.consumeTokenId(`dev:${p.jti}`, new Date((p.exp as number) * 1000))) throw new AuthenticationError('device proof already used')

    const product: Product = input.product ?? 'POS'
    return await this.d.uow.run(async tx => {
      const owner = await this.upsertOwner(identity, tx)
      let store: StoreRecord | null
      if ('storeId' in input.store) {
        store = await this.d.repo.findStore(input.store.storeId, tx, true)
        if (store === null || store.ownerId !== owner.id) throw new DomainError('STORE_NOT_FOUND', 'store not found')
        // A parking installation never joins a POS store (and vice versa): plans and trials are per product.
        if (store.product !== product) throw new DomainError('PRODUCT_MISMATCH', 'store belongs to another product')
      } else {
        const localId = input.store.localStoreId.trim()
        if (localId === '' || localId.length > 64) throw new DomainError('VALIDATION', 'invalid localStoreId')
        store = await this.d.repo.findStoreByLocalId(owner.id, product, localId, tx) ??
          await this.d.repo.createStore({ ownerId: owner.id, product, localStoreId: localId, name: input.store.name.slice(0, 120) }, tx)
        store = await this.d.repo.findStore(store.id, tx, true)
        if (store === null) throw new DomainError('STORE_NOT_FOUND', 'store not found')
      }

      const existing = await this.d.repo.findInstallation(input.installationId, tx, true)
      if (existing !== null && existing.storeId !== store.id && existing.status === 'ACTIVE') {
        throw new DomainError('INSTALLATION_CONFLICT', 'installation is bound to another store; revoke it first')
      }
      const alreadyActiveHere = existing !== null && existing.storeId === store.id && existing.status === 'ACTIVE'
      if (!alreadyActiveHere) {
        const plan = await resolvePlanFor(this.d, store.id, tx)
        const max = plan.limits.maxRegisters
        if (typeof max === 'number' && await this.d.repo.countActiveInstallations(store.id, tx) >= max) {
          throw new DomainError('DEVICE_LIMIT_REACHED', 'device limit of the plan reached')
        }
      }
      await this.d.repo.upsertInstallation({ installationId: input.installationId, storeId: store.id, publicKeyPem }, tx)
      await this.d.repo.bumpEntitlementSeq(store.id, tx)
      await this.d.repo.audit({ actorType: 'OWNER', actorId: owner.id, action: existing === null ? 'installation.enrolled' : 'installation.reenrolled', subjectType: 'store', subjectId: store.id, data: { installationId: input.installationId, product } }, tx)
      return { ownerId: owner.id, storeId: store.id, installationId: input.installationId }
    })
  }

  /** Verifies a short device token signed with the installation key (EdDSA). */
  async authenticateDevice (token: string, opts: { mutating: boolean }): Promise<InstallationRecord> {
    let installation: InstallationRecord | null = null
    try {
      const unverified = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as Record<string, unknown>
      const insId = unverified.iss
      if (typeof insId !== 'string' || !UUID.test(insId)) throw new Error('bad iss')
      installation = await this.d.repo.findInstallation(insId)
      if (installation === null) throw new Error('unknown installation')
      const payload = this.d.deviceSignatures.verify(token, installation.publicKeyPem, Math.floor(this.d.clock.now().getTime() / 1000), 300)
      if (payload.aud !== 'billing' || payload.iss !== insId || typeof payload.jti !== 'string') throw new Error('bad claims')
      if (opts.mutating && !await this.d.repo.consumeTokenId(`dev:${payload.jti}`, new Date((payload.exp as number) * 1000))) throw new Error('replay')
    } catch {
      throw new AuthenticationError('invalid device token')
    }
    if (installation.status !== 'ACTIVE') throw new DomainError('INSTALLATION_REVOKED', 'installation revoked')
    void this.d.repo.touchInstallation(installation.installationId, this.d.clock.now()).catch(() => {})
    return installation
  }

  async listInstallations (ownerId: string, storeId: string): Promise<InstallationRecord[]> {
    await this.requireOwnedStore(ownerId, storeId)
    return await this.d.repo.listInstallations(storeId)
  }

  async revokeInstallation (ownerId: string, storeId: string, installationId: string): Promise<void> {
    await this.d.uow.run(async tx => {
      // Store first (global lock order); ownership checked under the lock.
      const store = await this.d.repo.findStore(storeId, tx, true)
      if (store === null || store.ownerId !== ownerId) throw new DomainError('STORE_NOT_FOUND', 'store not found')
      const ins = await this.d.repo.findInstallation(installationId, tx, true)
      if (ins === null || ins.storeId !== storeId) throw new DomainError('NOT_FOUND', 'installation not found')
      if (ins.status === 'REVOKED') return
      await this.d.repo.revokeInstallation(installationId, this.d.clock.now(), tx)
      await this.d.repo.bumpEntitlementSeq(storeId, tx)
      await this.d.repo.audit({ actorType: 'OWNER', actorId: ownerId, action: 'installation.revoked', subjectType: 'store', subjectId: storeId, data: { installationId } }, tx)
    })
  }
}
