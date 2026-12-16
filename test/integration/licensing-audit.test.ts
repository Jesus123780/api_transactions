import { generateKeyPairSync } from 'node:crypto'
import request from 'supertest'
import { evaluatePermit, PosPermitStore } from '../../src/modules/billing/contracts/pos-permit-verifier'
import { type PermitClaims } from '../../src/modules/billing/domain/entitlement'
import { Ed25519EntitlementSigner } from '../../src/modules/billing/infrastructure/signing/ed25519-signer'
import { bog, Harness, iso } from '../helpers/harness'

/** Licensing / offline policy audit, using the reference POS verifier against the real API. */
const h = new Harness()
afterAll(async () => { await h.close() })
beforeEach(async () => { await h.reset() })

const M = (count: number): { unit: 'MONTH', count: number } => ({ unit: 'MONTH', count })
const DAY = 86_400_000
const jwks = async (): Promise<{ keys: Array<Record<string, unknown>> }> => (await request(h.app).get('/api/v1/billing/jwks').expect(200)).body

const paidStore = async (interval = M(12), owner = 'o1'): Promise<{ storeId: string, device: ReturnType<Harness['newDevice']>, pos: PosPermitStore }> => {
  const device = h.newDevice()
  const { storeId } = await h.enroll(device, owner, { localStoreId: 'A', name: 'A' })
  const res = await h.checkout(await h.ownerToken(owner), storeId, await h.price(interval, 9_000_000))
  await h.payAndNotify(res.body.checkout.params.reference, res.body.amountCents)
  return { storeId, device, pos: new PosPermitStore({ storeId, installationId: device.installationId, issuer: h.issuer }) }
}

describe('offline policy', () => {
  it('at most 7 days without verification; the state is technical (LICENSE_UNVERIFIED), not debt', async () => {
    h.clock.set(bog('2027-01-01T09:00:00'))
    const { pos, device } = await paidStore()
    pos.accept((await h.permit(device)).permit, await jwks(), h.clock.now())
    const t0 = h.clock.now().getTime()
    expect(evaluatePermit(pos.permit, new Date(t0 + 7 * DAY - 1)).state).toBe('ACTIVE')
    const offline = evaluatePermit(pos.permit, new Date(t0 + 7 * DAY))
    expect(offline.state).toBe('LICENSE_UNVERIFIED')
    expect(offline.can('SELL')).toBe(false)
    expect(offline.can('CLOSE_CASH')).toBe(true)
  })

  it('the paid term wins over the offline tolerance: blocked as UNPAID at the cut-off, even offline', async () => {
    h.clock.set(bog('2027-01-01T09:00:00'))
    const { pos, device } = await paidStore(M(1))
    h.clock.set(bog('2027-01-29T09:00:00')) // 3 days before the end of the month
    pos.accept((await h.permit(device)).permit, await jwks(), h.clock.now())
    expect(pos.permit?.claims.offlineUntil).toBe(iso(bog('2027-02-01T09:00:00')))
    expect(evaluatePermit(pos.permit, bog('2027-02-01T08:59:59')).state).toBe('ACTIVE')
    expect(evaluatePermit(pos.permit, bog('2027-02-01T09:00:00')).state).toBe('BLOCKED_UNPAID')
  })

  it('renews before expiry and recovers automatically after reconnecting', async () => {
    h.clock.set(bog('2027-01-01T09:00:00'))
    const { pos, device } = await paidStore()
    const keys = await jwks()
    let lastOffline = 0
    for (let i = 0; i < 4; i++) {
      expect(pos.accept((await h.permit(device)).permit, keys, h.clock.now())).toBe('ACCEPTED')
      const d = evaluatePermit(pos.permit, h.clock.now())
      expect(d.shouldRefreshNow).toBe(false)
      const offlineUntil = Date.parse(String(pos.permit?.claims.offlineUntil))
      expect(offlineUntil).toBeGreaterThan(lastOffline)
      lastOffline = offlineUntil
      h.clock.advance(3600_000) // refreshAfter = 1 h
      expect(evaluatePermit(pos.permit, h.clock.now()).shouldRefreshNow).toBe(true)
    }
    h.clock.advance(8 * DAY) // offline for 8 days
    expect(evaluatePermit(pos.permit, h.clock.now()).state).toBe('LICENSE_UNVERIFIED')
    pos.accept((await h.permit(device)).permit, keys, h.clock.now())
    expect(evaluatePermit(pos.permit, h.clock.now()).state).toBe('ACTIVE')
  })
})

describe('installations', () => {
  it('several registers share the license; revoking one cuts it online immediately; offline it keeps its cached permit until offlineUntil (documented limit)', async () => {
    h.clock.set(bog('2027-01-01T09:00:00'))
    const { storeId, device: a1, pos: p1 } = await paidStore()
    const a2 = h.newDevice()
    const a3 = h.newDevice()
    await h.enroll(a2, 'o1', { storeId })
    await h.enroll(a3, 'o1', { storeId })
    const keys = await jwks()
    const p3 = new PosPermitStore({ storeId, installationId: a3.installationId, issuer: h.issuer })
    p1.accept((await h.permit(a1)).permit, keys, h.clock.now())
    p3.accept((await h.permit(a3)).permit, keys, h.clock.now())
    expect((await h.permit(a2)).claims.allowed).toBe(true)

    await request(h.app).delete(`/api/v1/billing/owner/stores/${storeId}/installations/${a3.installationId}`).set('Authorization', `Bearer ${await h.ownerToken('o1')}`).expect(204)
    expect((await request(h.app).get('/api/v1/billing/device/entitlement').set('Authorization', `Bearer ${h.deviceToken(a3)}`)).status).toBe(403)
    // Limitation: a revoked register that stays offline keeps operating until its permit expires (≤ 7 days).
    expect(evaluatePermit(p3.permit, new Date(h.clock.now().getTime() + 6 * DAY)).state).toBe('ACTIVE')
    expect(evaluatePermit(p3.permit, new Date(h.clock.now().getTime() + 7 * DAY)).state).toBe('LICENSE_UNVERIFIED')
    // A permit issued to one register is rejected by another.
    const foreign = (await h.permit(a2)).permit
    expect(() => p1.accept(foreign, keys, h.clock.now())).toThrow(/another store\/installation/)
  })
})

describe('Ed25519 key rotation', () => {
  it('new kid → POS refetches JWKS; old permits stay valid while the previous key is published; removed keys are rejected', async () => {
    h.clock.set(bog('2027-01-01T09:00:00'))
    const { device, pos, storeId } = await paidStore()
    const oldKeys = await jwks()
    const oldPermit = (await h.permit(device)).permit
    pos.accept(oldPermit, oldKeys, h.clock.now())

    const original = h.services.deps.signer
    const next = new Ed25519EntitlementSigner(generateKeyPairSync('ed25519').privateKey, 'k2', oldKeys.keys)
    h.services.deps.signer = next
    try {
      h.clock.advance(3600_000)
      const newPermit = (await h.permit(device)).permit
      expect(() => pos.accept(newPermit, oldKeys, h.clock.now())).toThrow(/unknown key/)
      const rotated = await jwks()
      expect(rotated.keys.map(k => k.kid)).toEqual(['k2', oldKeys.keys[0].kid])
      expect(pos.accept(newPermit, rotated, h.clock.now())).toBe('ACCEPTED')
      // Another register still holding an old-key permit verifies it with the rotated JWKS.
      const other = new PosPermitStore({ storeId, installationId: device.installationId, issuer: h.issuer })
      expect(other.accept(oldPermit, rotated, h.clock.now())).toBe('ACCEPTED')
      // After the rotation window the previous key is withdrawn.
      expect(() => new PosPermitStore({ storeId, installationId: device.installationId, issuer: h.issuer }).accept(oldPermit, { keys: [next.jwks().keys[0]] }, h.clock.now())).toThrow(/unknown key/)
    } finally {
      h.services.deps.signer = original
    }
  })

  it('a permit signed by a key that is not in the JWKS (forged) is rejected', async () => {
    const { device, pos } = await paidStore()
    const claims = (await h.permit(device)).claims
    const keys = await jwks()
    const forged = new Ed25519EntitlementSigner(generateKeyPairSync('ed25519').privateKey, keys.keys[0].kid as string)
    const token = forged.sign({ ...(claims as unknown as PermitClaims), coverageEndsAt: '2099-01-01T00:00:00.000Z' })
    expect(() => pos.accept(token, keys, h.clock.now())).toThrow(/invalid signature/)
  })
})

describe('anti-rollback sequence after a database restore', () => {
  it('a restored (lower) sequence makes the POS ignore new permits until the runbook bumps it', async () => {
    const { device, pos, storeId } = await paidStore()
    const keys = await jwks()
    pos.accept((await h.permit(device)).permit, keys, h.clock.now())
    // Simulated restore from an older backup (test-only DML).
    await h.sequelize.query('UPDATE stores SET entitlement_seq = 0 WHERE id = $1', { bind: [storeId] })
    h.clock.advance(60_000)
    expect(pos.accept((await h.permit(device)).permit, keys, h.clock.now())).toBe('IGNORED_OLDER')
    // Runbook (docs/billing/OPERATIONS.md): after any restore, raise every sequence above anything issued.
    await h.sequelize.query('UPDATE stores SET entitlement_seq = entitlement_seq + 1000000')
    expect(pos.accept((await h.permit(device)).permit, keys, h.clock.now())).toBe('ACCEPTED')
  })
})
