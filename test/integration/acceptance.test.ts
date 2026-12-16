import request from 'supertest'
import { bog, Harness, iso } from '../helpers/harness'

/** Acceptance cases of the plan (§9) with a controlled clock (Bogotá wall times). */
const h = new Harness()
afterAll(async () => { await h.close() })
beforeEach(async () => { await h.reset() })

const M = (count: number): { unit: 'MONTH', count: number } => ({ unit: 'MONTH', count })
const count = async (table: string, storeId: string): Promise<number> => {
  // Test-only verification query; counts obligations through the subscription of the store.
  const [rows] = await h.sequelize.query(`SELECT count(o.id)::int AS n FROM ${table} o JOIN subscriptions s ON s.id = o.subscription_id WHERE s.store_id = $1`, { bind: [storeId] })
  return (rows as Array<{ n: number }>)[0].n
}

const setupStore = async (owner = 'owner-1', local = 'A'): Promise<{ storeId: string, token: string, device: ReturnType<Harness['newDevice']> }> => {
  const device = h.newDevice()
  const { storeId } = await h.enroll(device, owner, { localStoreId: local, name: `Store ${local}` })
  // `token` is the owner identity; a fresh 15-min session is opened for each portal call (clock moves).
  return { storeId, token: owner, device }
}

const pay = async (owner: string, storeId: string, priceId?: string): Promise<{ reference: string, amount: number, txId: string }> => {
  const res = await h.checkout(await h.ownerToken(owner), storeId, priceId)
  expect(res.status).toBe(201)
  const reference = res.body.checkout.params.reference as string
  const txId = await h.payAndNotify(reference, res.body.amountCents as number)
  return { reference, amount: res.body.amountCents, txId }
}

describe('acceptance', () => {
  it('two devices activating the same store share one trial; reinstalling keeps the deadline', async () => {
    h.clock.set(bog('2027-03-01T09:00:00'))
    const { storeId, device } = await setupStore()
    const second = h.newDevice()
    await h.enroll(second, 'owner-1', { storeId })
    const [a, b] = await Promise.all([h.activateTrial(device), h.activateTrial(second)])
    expect([a.status, b.status].sort((x, y) => x - y)).toEqual([200, 201])
    expect(a.body.trial.endsAt).toBe(iso(bog('2027-03-16T09:00:00')))
    expect(b.body.trial.endsAt).toBe(a.body.trial.endsAt)

    h.clock.set(bog('2027-03-05T10:00:00'))
    const reinstall = h.newDevice()
    await h.enroll(reinstall, 'owner-1', { localStoreId: 'A', name: 'Store A' })
    const again = await h.activateTrial(reinstall)
    expect(again.status).toBe(200)
    expect(again.body.trial.endsAt).toBe(iso(bog('2027-03-16T09:00:00')))
    expect(await count('obligations', storeId)).toBe(0)
  })

  it('annual paid during the trial: one payment, plan starts at trial end, no second charge', async () => {
    h.clock.set(bog('2027-03-01T09:00:00'))
    const { storeId, token, device } = await setupStore()
    await h.activateTrial(device)
    const annual = await h.price(M(12), 120_000_000)
    h.clock.set(bog('2027-03-10T11:00:00'))
    await pay(token, storeId, annual)
    const sub = await h.subscription(storeId)
    expect(iso(sub.coverageEndsAt)).toBe(iso(bog('2028-03-16T09:00:00')))
    const [rows] = await h.sequelize.query('SELECT period_start_at, period_end_at FROM obligations WHERE status = $1', { bind: ['PAID'] })
    expect(iso((rows as any[])[0].period_start_at)).toBe(iso(bog('2027-03-16T09:00:00')))

    h.clock.set(bog('2027-03-16T09:00:01'))
    await h.drain()
    const p = await h.permit(device)
    expect(p.claims).toMatchObject({ allowed: true, status: 'ACTIVE' })
    expect(await count('obligations', storeId)).toBe(1)
    expect((await h.services.repo.listReceipts(storeId)).length).toBe(1)
  })

  it('trial expires without purchase: access until just before the cut-off, then blocked with zero debt', async () => {
    h.clock.set(bog('2027-03-01T09:00:00'))
    const { storeId, device } = await setupStore()
    await h.activateTrial(device)
    h.clock.set(new Date(bog('2027-03-16T09:00:00').getTime() - 1000))
    expect((await h.permit(device)).claims.allowed).toBe(true)
    h.clock.set(bog('2027-03-16T09:00:00'))
    const p = await h.permit(device)
    expect(p.claims).toMatchObject({ allowed: false, reason: 'TRIAL_EXPIRED' })
    await h.drain()
    expect((await h.subscription(storeId)).status).toBe('TRIAL_EXPIRED')
    expect(await count('obligations', storeId)).toBe(0)
  })

  it('first monthly payment after the trial expired reactivates until the same time next month', async () => {
    h.clock.set(bog('2027-03-01T09:00:00'))
    const { storeId, token, device } = await setupStore()
    await h.activateTrial(device)
    const monthly = await h.price(M(1), 9_900_000)
    h.clock.set(bog('2027-03-20T14:00:00'))
    await pay(token, storeId, monthly)
    expect(iso((await h.subscription(storeId)).coverageEndsAt)).toBe(iso(bog('2027-04-20T14:00:00')))
    expect((await h.permit(device)).claims.allowed).toBe(true)
  })

  it('annual from 2026-12-15 09:00: one obligation, no intermediate charges; early renewal adds exactly one year; duplicate event ignored', async () => {
    h.clock.set(bog('2026-12-15T09:00:00'))
    const { storeId, token } = await setupStore('owner-b', 'B')
    const annual = await h.price(M(12), 120_000_000)
    await pay(token, storeId, annual)
    expect(iso((await h.subscription(storeId)).coverageEndsAt)).toBe(iso(bog('2027-12-15T09:00:00')))
    for (const m of ['2027-01-15', '2027-04-15', '2027-08-15', '2027-11-30']) { h.clock.set(bog(`${m}T12:00:00`)); await h.drain() }
    expect(await count('obligations', storeId)).toBe(1)

    h.clock.set(bog('2027-12-01T10:00:00'))
    const { txId } = await pay(token, storeId, annual)
    expect(iso((await h.subscription(storeId)).coverageEndsAt)).toBe(iso(bog('2028-12-15T09:00:00')))
    await h.webhook(txId)
    await h.webhook(txId)
    expect(iso((await h.subscription(storeId)).coverageEndsAt)).toBe(iso(bog('2028-12-15T09:00:00')))
    expect(await count('obligations', storeId)).toBe(2)
  })

  it('annual not renewed, no grace: suspended at the end of the paid year; owner can still pay', async () => {
    h.clock.set(bog('2026-12-15T09:00:00'))
    const { storeId, token, device } = await setupStore()
    const annual = await h.price(M(12), 120_000_000)
    await pay(token, storeId, annual)
    h.clock.set(bog('2027-12-15T09:00:00'))
    await h.drain()
    expect((await h.subscription(storeId)).status).toBe('SUSPENDED')
    expect((await h.permit(device)).claims).toMatchObject({ allowed: false, reason: 'UNPAID' })
    expect((await h.checkout(await h.ownerToken(token), storeId, annual)).status).toBe(201)
  })

  it('monthly → annual requested mid-month: annual starts at the next cut-off, no extra monthly obligation', async () => {
    h.clock.set(bog('2027-01-31T09:00:00'))
    const { storeId, token } = await setupStore()
    const monthly = await h.price(M(1), 9_900_000)
    const annual = await h.price(M(12), 99_000_000)
    await pay(token, storeId, monthly)
    h.clock.set(bog('2027-02-14T12:00:00'))
    const change = await request(h.app).post(`/api/v1/billing/owner/stores/${storeId}/price-change`).set('Authorization', `Bearer ${await h.ownerToken(token)}`).set('Idempotency-Key', 'chg-key-0001').send({ priceId: annual })
    expect(change.status).toBe(202)
    expect(change.body.scheduledChange.effectiveAt).toBe(iso(bog('2027-02-28T09:00:00')))
    await pay(token, storeId) // defaults to the scheduled price
    const sub = await h.subscription(storeId)
    expect(iso(sub.coverageEndsAt)).toBe(iso(bog('2028-02-28T09:00:00')))
    const [rows] = await h.sequelize.query('SELECT o.amount_cents::bigint AS a FROM obligations o JOIN subscriptions s ON s.id = o.subscription_id WHERE s.store_id = $1 AND o.status = $2 ORDER BY o.seq', { bind: [storeId, 'PAID'] })
    expect((rows as Array<{ a: string }>).map(r => Number(r.a))).toEqual([9_900_000, 99_000_000])
  })

  it('monthly anchored on Jan 31 renews to Feb 28 and then Mar 31', async () => {
    h.clock.set(bog('2027-01-31T09:00:00'))
    const { storeId, token } = await setupStore()
    const monthly = await h.price(M(1), 9_900_000)
    await pay(token, storeId, monthly)
    expect(iso((await h.subscription(storeId)).coverageEndsAt)).toBe(iso(bog('2027-02-28T09:00:00')))
    h.clock.set(bog('2027-02-20T09:00:00'))
    await pay(token, storeId, monthly)
    expect(iso((await h.subscription(storeId)).coverageEndsAt)).toBe(iso(bog('2027-03-31T09:00:00')))
  })

  it('custom 4-month price from Mar 1: second period starts Jul 1 without code changes', async () => {
    h.clock.set(bog('2027-03-01T00:00:00'))
    const { storeId, token } = await setupStore()
    const custom = await h.price(M(4), 36_000_000)
    await pay(token, storeId, custom)
    expect(iso((await h.subscription(storeId)).coverageEndsAt)).toBe(iso(bog('2027-07-01T00:00:00')))
    h.clock.set(bog('2027-06-20T00:00:00'))
    await pay(token, storeId, custom)
    const [rows] = await h.sequelize.query('SELECT period_start_at FROM obligations WHERE seq = 2')
    expect(iso((rows as any[])[0].period_start_at)).toBe(iso(bog('2027-07-01T00:00:00')))
  })

  it('every canonical frequency works through the same flow', async () => {
    h.clock.set(bog('2027-01-15T09:00:00'))
    const cases: Array<[{ unit: 'DAY' | 'WEEK' | 'MONTH', count: number }, string]> = [
      [{ unit: 'WEEK', count: 1 }, '2027-01-22T09:00:00'], [M(1), '2027-02-15T09:00:00'], [M(2), '2027-03-15T09:00:00'], [M(3), '2027-04-15T09:00:00'],
      [M(6), '2027-07-15T09:00:00'], [M(12), '2028-01-15T09:00:00'], [M(24), '2029-01-15T09:00:00'], [{ unit: 'DAY', count: 45 }, '2027-03-01T09:00:00']
    ]
    for (const [i, [interval, end]] of cases.entries()) {
      const { storeId, token } = await setupStore(`owner-f${i}`, `F${i}`)
      await pay(token, storeId, await h.price(interval, 1_000_000 * (i + 1), `plan-f${i}`))
      expect(iso((await h.subscription(storeId)).coverageEndsAt)).toBe(iso(bog(end)))
    }
  })
})
