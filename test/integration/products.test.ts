import { randomUUID } from 'node:crypto'
import request from 'supertest'
import { ADMIN_TOKEN, Harness, bog } from '../helpers/harness'

/**
 * Several applications on one billing: a parking lot and a POS of the same owner are separate stores,
 * see only their product's plans, get their product's trial plan and cannot buy the other product's plans.
 */
const h = new Harness()
afterAll(async () => { await h.close() })
beforeEach(async () => { await h.reset() })

const M1 = { unit: 'MONTH' as const, count: 1 }
const admin = `Bearer ${ADMIN_TOKEN}`

describe('billing products (POS / PARKING)', () => {
  it('separates stores, catalog, trial plan and checkout by product', async () => {
    const posPrice = await h.price(M1, 9_900_000, 'pos-basic', { maxRegisters: 3 }, 'POS')
    const parkingPrice = await h.price(M1, 7_900_000, 'parking-basic', { maxRegisters: 1 }, 'PARKING')
    await h.price(M1, 1, 'parking-trial', { maxRegisters: 2 }, 'PARKING')
    await request(h.app).patch('/api/v1/billing/admin/settings').set('Authorization', admin).send({ trialPlanCodeByProduct: { PARKING: 'parking-trial' } }).expect(200)

    // Same owner and same local id in both apps: two different stores.
    const pos = h.newDevice()
    const parking = h.newDevice()
    const { storeId: posStore } = await h.enroll(pos, 'owner-1', { localStoreId: '1', name: 'Restaurante' })
    const { storeId: parkingStore } = await h.enroll(parking, 'owner-1', { localStoreId: '1', name: 'Parqueadero' }, 'PARKING')
    expect(parkingStore).not.toBe(posStore)

    // Catalog per product (POS is the default for existing clients).
    const posCatalog = (await request(h.app).get('/api/v1/billing/plans').expect(200)).body
    const parkingCatalog = (await request(h.app).get('/api/v1/billing/plans?product=PARKING').expect(200)).body
    expect(posCatalog.prices.map((p: { planCode: string }) => p.planCode)).toEqual(['pos-basic'])
    expect(parkingCatalog.prices.map((p: { planCode: string }) => p.planCode).sort()).toEqual(['parking-basic', 'parking-trial'])
    expect(parkingCatalog.prices.every((p: { product: string }) => p.product === 'PARKING')).toBe(true)

    // Trial plan of the product.
    expect((await h.activateTrial(parking)).status).toBe(201)
    expect((await h.permit(parking)).claims.plan.code).toBe('parking-trial')
    expect((await h.activateTrial(pos)).status).toBe(201)
    expect((await h.permit(pos)).claims.plan.code).toBeNull()

    // A store cannot buy another product's plan.
    const owner = await h.ownerToken('owner-1')
    expect((await h.checkout(owner, parkingStore, posPrice)).status).toBe(422)
    expect((await h.checkout(owner, posStore, parkingPrice)).status).toBe(422)
    const ok = await h.checkout(owner, parkingStore, parkingPrice)
    expect(ok.status).toBe(201)
    await h.payAndNotify(ok.body.checkout.params.reference, ok.body.amountCents)
    expect((await h.permit(parking)).claims.plan.code).toBe('parking-basic')

    // Scheduling a change to another product's plan is rejected as well.
    const change = await request(h.app).post(`/api/v1/billing/owner/stores/${parkingStore}/price-change`).set('Authorization', `Bearer ${owner}`).set('Idempotency-Key', randomUUID()).send({ priceId: posPrice })
    expect(change.status).toBe(422)

    const stores = (await request(h.app).get('/api/v1/billing/owner/stores').set('Authorization', `Bearer ${owner}`).expect(200)).body.stores
    expect(stores.map((s: { product: string }) => s.product).sort()).toEqual(['PARKING', 'POS'])
  })

  it('rejects joining a store of another product and invalid trial settings', async () => {
    const pos = h.newDevice()
    const { storeId } = await h.enroll(pos, 'owner-2', { localStoreId: 'A', name: 'POS' })
    const parking = h.newDevice()
    const res = await h.enrollRaw(parking, 'owner-2', { storeId }, 'PARKING')
    expect(res.status).toBe(409)
    expect(res.body.error?.code ?? res.body.code).toBe('PRODUCT_MISMATCH')

    await h.price(M1, 9_900_000, 'pos-only', {}, 'POS')
    await request(h.app).patch('/api/v1/billing/admin/settings').set('Authorization', admin).send({ trialPlanCodeByProduct: { PARKING: 'pos-only' } }).expect(422)
    await request(h.app).patch('/api/v1/billing/admin/settings').set('Authorization', admin).send({ trialPlanCodeByProduct: { POS: null } }).expect(422)
  })

  it('uses the trial length of the product and falls back to trialDays', async () => {
    await request(h.app).patch('/api/v1/billing/admin/settings').set('Authorization', admin).send({ trialDaysByProduct: { POS: 5 } }).expect(200)
    const pos = h.newDevice()
    const parking = h.newDevice()
    await h.enroll(pos, 'owner-3', { localStoreId: '1', name: 'Restaurante' })
    await h.enroll(parking, 'owner-3', { localStoreId: '1', name: 'Parqueadero' }, 'PARKING')
    const posTrial = await h.activateTrial(pos)
    const parkingTrial = await h.activateTrial(parking)
    expect(posTrial.status).toBe(201)
    expect(posTrial.body.trial.endsAt).toBe(bog('2027-03-06T09:00:00').toISOString())
    expect(parkingTrial.body.trial.endsAt).toBe(bog('2027-03-16T09:00:00').toISOString())
    expect((await h.permit(pos)).claims.entitledUntil).toBe(bog('2027-03-06T09:00:00').toISOString())

    for (const bad of [{ POS: 91 }, { POS: -1 }, { STORE: 5 }]) {
      await request(h.app).patch('/api/v1/billing/admin/settings').set('Authorization', admin).send({ trialDaysByProduct: bad }).expect(422)
    }
  })
})
