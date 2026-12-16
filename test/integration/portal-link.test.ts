import request from 'supertest'
import { bog, Harness } from '../helpers/harness'

/**
 * Portal access opened from an enrolled register (no broker change needed): the register asks for a
 * one-use link; the link becomes an owner session bound to that store and scope.
 */
const h = new Harness()
afterAll(async () => { await h.close() })
beforeEach(async () => { await h.reset(); h.clock.set(bog('2027-01-01T09:00:00')) })

const M = (count: number): { unit: 'MONTH', count: number } => ({ unit: 'MONTH', count })
const api = '/api/v1/billing'

const register = async (owner = 'o1', local = 'A'): Promise<{ storeId: string, device: ReturnType<Harness['newDevice']> }> => {
  const device = h.newDevice()
  const { storeId } = await h.enroll(device, owner, { localStoreId: local, name: local })
  return { storeId, device }
}
const link = async (device: ReturnType<Harness['newDevice']>, scope?: 'PAY' | 'MANAGE'): Promise<request.Response> =>
  await request(h.app).post(`${api}/device/portal-link`).set('Authorization', `Bearer ${h.deviceToken(device)}`).send(scope === undefined ? {} : { scope })
const exchange = async (code: string): Promise<request.Response> => await request(h.app).post(`${api}/auth/portal-link/exchange`).send({ code })
const session = async (device: ReturnType<Harness['newDevice']>, scope?: 'PAY' | 'MANAGE'): Promise<string> => {
  const l = await link(device, scope)
  expect(l.status).toBe(201)
  const s = await exchange(l.body.code)
  expect(s.status).toBe(201)
  return s.body.token as string
}
const get = (path: string, token: string): request.Test => request(h.app).get(`${api}${path}`).set('Authorization', `Bearer ${token}`)
const post = (path: string, token: string, body: object): request.Test => request(h.app).post(`${api}${path}`).set('Authorization', `Bearer ${token}`).set('Idempotency-Key', `k-${Math.random().toString(36).slice(2, 12)}`).send(body)

describe('portal link issued by a register', () => {
  it('defaults to PAY: the session pays, sees status and receipts, and cannot manage', async () => {
    const { storeId, device } = await register()
    const price = await h.price(M(1), 5_000_000)
    const l = await link(device)
    expect(l.status).toBe(201)
    expect(l.body).toMatchObject({ scope: 'PAY' })
    expect(l.body.url).toBe(`https://portal.test/owner#link=${encodeURIComponent(l.body.code as string)}`)
    expect(l.headers['cache-control']).toBe('no-store')

    const s = await exchange(l.body.code)
    expect(s.status).toBe(201)
    expect(s.body).toMatchObject({ storeId, scope: 'PAY' })
    const token = s.body.token as string

    await get(`/owner/stores/${storeId}/subscription`, token).expect(200)
    const c = await h.checkout(token, storeId, price)
    expect(c.status).toBe(201)
    await h.payAndNotify(c.body.checkout.params.reference, c.body.amountCents)
    expect((await get(`/owner/checkout-attempts/${c.body.attemptId}`, token).expect(200)).body.status).toBe('APPROVED')
    expect((await get(`/owner/stores/${storeId}/receipts`, token).expect(200)).body.receipts).toHaveLength(1)

    expect((await post(`/owner/stores/${storeId}/renewal`, token, { renew: false })).status).toBe(403)
    expect((await post(`/owner/stores/${storeId}/price-change`, token, { priceId: price })).status).toBe(403)
    expect((await get(`/owner/stores/${storeId}/installations`, token)).status).toBe(403)
    expect((await h.subscription(storeId)).cancelAtPeriodEnd).toBe(false)
  })

  it('MANAGE allows renewal and registers, still only for that store', async () => {
    const { storeId, device } = await register()
    const c = await h.checkout(await h.ownerToken('o1'), storeId, await h.price(M(1), 5_000_000))
    await h.payAndNotify(c.body.checkout.params.reference, c.body.amountCents)
    const token = await session(device, 'MANAGE')
    await post(`/owner/stores/${storeId}/renewal`, token, { renew: false }).expect(200)
    expect((await h.subscription(storeId)).cancelAtPeriodEnd).toBe(true)
    expect((await get(`/owner/stores/${storeId}/installations`, token).expect(200)).body.installations).toHaveLength(1)
  })

  it('is bound to the register store: other stores of the same owner are invisible (404)', async () => {
    const a = await register('o1', 'A')
    const b = await register('o1', 'B')
    const price = await h.price(M(1), 5_000_000)
    const full = await h.ownerToken('o1')
    const other = await h.checkout(full, b.storeId, price)
    expect(other.status).toBe(201)

    const token = await session(a.device, 'MANAGE')
    expect((await get('/owner/stores', token).expect(200)).body.stores.map((x: { id: string }) => x.id)).toEqual([a.storeId])
    expect((await get(`/owner/stores/${b.storeId}/subscription`, token)).status).toBe(404)
    expect((await get(`/owner/stores/${b.storeId}/receipts`, token)).status).toBe(404)
    expect((await h.checkout(token, b.storeId, price)).status).toBe(404)
    expect((await get(`/owner/checkout-attempts/${other.body.attemptId}`, token)).status).toBe(404)
    // The IdP (FULL) session keeps seeing both stores.
    expect((await get('/owner/stores', full).expect(200)).body.stores).toHaveLength(2)
  })

  it('one use, 5 minutes, and only while the register stays active', async () => {
    const { storeId, device } = await register()
    const first = await link(device)
    expect((await exchange(first.body.code)).status).toBe(201)
    expect((await exchange(first.body.code)).status).toBe(401)

    const late = await link(device)
    h.clock.advance(6 * 60_000)
    expect((await exchange(late.body.code)).status).toBe(401)

    const beforeRevoke = await link(device)
    await request(h.app).delete(`${api}/owner/stores/${storeId}/installations/${device.installationId}`).set('Authorization', `Bearer ${await h.ownerToken('o1')}`).expect(204)
    expect((await exchange(beforeRevoke.body.code)).status).toBe(401)
    expect((await link(device)).status).toBe(403)
  })

  it('link codes and sessions are not interchangeable, and forged codes are refused', async () => {
    const { storeId, device } = await register()
    const l = await link(device)
    expect((await get(`/owner/stores/${storeId}/subscription`, l.body.code)).status).toBe(401)
    const token = (await exchange(l.body.code)).body.token as string
    expect((await exchange(token)).status).toBe(401)
    const [hd, , sig] = (l.body.code as string).split('.')
    const forged = Buffer.from(JSON.stringify({ scp: 'MANAGE' })).toString('base64url')
    expect((await exchange(`${hd}.${forged}.${sig}`)).status).toBe(401)
    expect((await link(device, 'FULL' as 'PAY')).status).toBe(422)
  })

  it('leaves an audit trail of the issue and of the session opened with it', async () => {
    const { storeId, device } = await register()
    await session(device)
    const [rows] = await h.sequelize.query('SELECT action, actor_type FROM audit_log WHERE subject_id = $1 AND action IN (\'owner.portal_link_issued\', \'owner.session_started\') ORDER BY id', { bind: [storeId] })
    expect(rows).toEqual([{ action: 'owner.portal_link_issued', actor_type: 'DEVICE' }, { action: 'owner.session_started', actor_type: 'OWNER' }])
  })
})
