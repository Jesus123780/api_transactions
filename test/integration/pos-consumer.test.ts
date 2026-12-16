import request from 'supertest'
import { evaluatePermit, PosPermitStore } from '../../src/modules/billing/contracts/pos-permit-verifier'
import { bog, Harness, iso } from '../helpers/harness'

/**
 * Simulates the POS consuming the contract (docs/billing/POS-CONTRACT.md): device auth, permit
 * verification with the public JWKS, anti-rollback, offline evaluation and allowed actions.
 * Scenario of the plan §7: owner with store A (monthly, cut 2027-01-31 09:00, one register offline)
 * and store B (annual paid 2026-12-15).
 */
const h = new Harness()
afterAll(async () => { await h.close() })
beforeAll(async () => { await h.reset() })

const M = (count: number): { unit: 'MONTH', count: number } => ({ unit: 'MONTH', count })
const jwks = async (): Promise<{ keys: Array<Record<string, unknown>> }> => (await request(h.app).get('/api/v1/billing/jwks').expect(200)).body

describe('POS consumer (stores A and B)', () => {
  it('runs the end-to-end scenario', async () => {
    const owner = 'owner-ab'
    const monthly = await h.price(M(1), 9_900_000)
    const annual = await h.price(M(12), 99_000_000)

    // Store B: annual paid 2026-12-15 09:00.
    h.clock.set(bog('2026-12-15T09:00:00'))
    const b1 = h.newDevice()
    const { storeId: storeB } = await h.enroll(b1, owner, { localStoreId: 'B', name: 'Tienda B' })
    let res = await h.checkout(await h.ownerToken(owner), storeB, annual)
    await h.payAndNotify(res.body.checkout.params.reference, res.body.amountCents)

    // Store A: monthly anchored so that the paid term ends 2027-01-31 09:00.
    h.clock.set(bog('2026-12-31T09:00:00'))
    const a1 = h.newDevice()
    const a2 = h.newDevice()
    const { storeId: storeA } = await h.enroll(a1, owner, { localStoreId: 'A', name: 'Tienda A' })
    await h.enroll(a2, owner, { storeId: storeA })
    res = await h.checkout(await h.ownerToken(owner), storeA, monthly)
    await h.payAndNotify(res.body.checkout.params.reference, res.body.amountCents)
    expect(iso((await h.subscription(storeA)).coverageEndsAt)).toBe(iso(bog('2027-01-31T09:00:00')))

    const keys = await jwks()
    const posA1 = new PosPermitStore({ storeId: storeA, installationId: a1.installationId, issuer: h.issuer })
    const posA2 = new PosPermitStore({ storeId: storeA, installationId: a2.installationId, issuer: h.issuer })
    const posB1 = new PosPermitStore({ storeId: storeB, installationId: b1.installationId, issuer: h.issuer })

    // Jan 30 10:00: all registers online and refreshed. A2 then goes offline.
    h.clock.set(bog('2027-01-30T10:00:00'))
    posA1.accept((await h.permit(a1)).permit, keys, h.clock.now())
    posA2.accept((await h.permit(a2)).permit, keys, h.clock.now())
    posB1.accept((await h.permit(b1)).permit, keys, h.clock.now())
    const stalePermitA1 = (await h.permit(a1)).permit // kept to simulate an old response arriving late

    // Permit never outlives the paid term (offline tolerance does not extend it).
    expect(posA2.permit?.claims.offlineUntil).toBe(iso(bog('2027-01-31T09:00:00')))

    // 08:30: an order is opened on A1 before the cut-off.
    const orderOpenedAt = bog('2027-01-31T08:30:00')

    // 09:00 cut-off: both registers block new sales; A2 does it offline with its stored permit.
    h.clock.set(bog('2027-01-31T09:00:00'))
    await h.drain()
    posA1.accept((await h.permit(a1)).permit, keys, h.clock.now())
    const d1 = evaluatePermit(posA1.permit, posA1.trustedNow(h.clock.now()))
    const d2 = evaluatePermit(posA2.permit, posA2.trustedNow(h.clock.now()))
    expect(d1.state).toBe('BLOCKED_UNPAID')
    expect(d2.state).toBe('BLOCKED_UNPAID')
    for (const d of [d1, d2]) {
      expect(d.can('SELL')).toBe(false)
      expect(d.can('OPEN_TABLE')).toBe(false)
      expect(d.can('CREATE_PRODUCT')).toBe(false)
      expect(d.can('CLOSE_CASH')).toBe(true)
      expect(d.can('READ_HISTORY')).toBe(true)
      expect(d.can('EXPORT')).toBe(true)
      expect(d.can('AUTHORIZED_REFUND')).toBe(true)
      expect(d.can('RENEW_SUBSCRIPTION')).toBe(true)
    }
    expect(d2.can('FINISH_OPEN_ORDER', { orderOpenedAt })).toBe(true)
    expect(d2.can('FINISH_OPEN_ORDER', { orderOpenedAt: bog('2027-01-31T09:05:00') })).toBe(false)
    expect(evaluatePermit(posA2.permit, bog('2027-01-31T11:00:00')).can('FINISH_OPEN_ORDER', { orderOpenedAt })).toBe(false) // 2 h window

    // Store B is not affected by A's debt.
    posB1.accept((await h.permit(b1)).permit, keys, h.clock.now())
    expect(evaluatePermit(posB1.permit, h.clock.now()).state).toBe('ACTIVE')

    // 09:40 owner pays from the phone: a decline, then an approval with the same reference; duplicate + late decline.
    h.clock.set(bog('2027-01-31T09:40:00'))
    res = await h.checkout(await h.ownerToken(owner), storeA, monthly)
    const ref = res.body.checkout.params.reference as string
    const declined = h.gateway.pay(ref, res.body.amountCents, 'DECLINED', bog('2027-01-31T09:41:00'))
    h.clock.set(bog('2027-01-31T09:43:00'))
    const approved = h.gateway.pay(ref, res.body.amountCents, 'APPROVED', bog('2027-01-31T09:43:00'))
    await h.webhook(approved.providerTxId)
    await h.webhook(approved.providerTxId)
    await h.webhook(declined.providerTxId)
    expect(iso((await h.subscription(storeA)).coverageEndsAt)).toBe(iso(bog('2027-02-28T09:43:00')))

    // A1 (online) refreshes and reactivates; the stale response arriving afterwards is ignored.
    h.clock.set(bog('2027-01-31T09:45:00'))
    expect(posA1.accept((await h.permit(a1)).permit, keys, h.clock.now())).toBe('ACCEPTED')
    expect(posA1.accept(stalePermitA1, keys, h.clock.now())).toBe('IGNORED_OLDER')
    expect(evaluatePermit(posA1.permit, h.clock.now()).can('SELL')).toBe(true)

    // A2 (still offline) stays blocked; rolling its clock back does not help.
    expect(evaluatePermit(posA2.permit, posA2.trustedNow(bog('2027-01-30T12:00:00'))).state).toBe('BLOCKED_UNPAID')
    // When A2 reconnects it gets the new permit.
    h.clock.set(bog('2027-01-31T15:00:00'))
    posA2.accept((await h.permit(a2)).permit, keys, h.clock.now())
    expect(evaluatePermit(posA2.permit, h.clock.now()).state).toBe('ACTIVE')
    expect(posA2.permit?.claims.entitledUntil).toBe(iso(bog('2027-02-28T09:43:00')))

    // Store B offline for 8 days with valid coverage → technical state, not debt.
    h.clock.set(bog('2027-02-01T10:00:00'))
    posB1.accept((await h.permit(b1)).permit, keys, h.clock.now())
    expect(evaluatePermit(posB1.permit, bog('2027-02-09T10:00:01')).state).toBe('LICENSE_UNVERIFIED')
    expect(posB1.permit?.claims.coverageEndsAt).toBe(iso(bog('2027-12-15T09:00:00')))
  })

  it('rejects permits for another store, forged keys and enforces OBSERVE mode as non-blocking', async () => {
    await h.reset()
    const d = h.newDevice()
    const { storeId } = await h.enroll(d, 'o1', { localStoreId: 'X', name: 'X' })
    const pos = new PosPermitStore({ storeId: '00000000-0000-4000-8000-000000000000', installationId: d.installationId, issuer: h.issuer })
    const keys = await jwks()
    const permit = (await h.permit(d)).permit
    expect(() => pos.accept(permit, { keys: [] }, h.clock.now())).toThrow(/unknown key/)
    expect(() => pos.accept(permit, keys, h.clock.now())).toThrow(/another store/)
    await request(h.app).put(`/api/v1/billing/admin/stores/${storeId}/enforcement`).set('Authorization', 'Bearer test-admin-token-not-a-secret').send({ mode: 'OBSERVE' }).expect(204)
    const own = new PosPermitStore({ storeId, installationId: d.installationId, issuer: h.issuer })
    own.accept((await h.permit(d)).permit, keys, h.clock.now())
    const decision = evaluatePermit(own.permit, h.clock.now())
    expect(decision.state).toBe('BLOCKED_NO_LICENSE')
    expect(decision.enforced).toBe(false)
    expect(decision.can('SELL')).toBe(true)
  })
})
