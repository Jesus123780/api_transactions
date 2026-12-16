import request from 'supertest'
import { bog, Harness } from '../helpers/harness'

const h = new Harness()
afterAll(async () => { await h.close() })
beforeEach(async () => { await h.reset() })

const M = (count: number): { unit: 'MONTH', count: number } => ({ unit: 'MONTH', count })
const enrollRaw = async (d: ReturnType<Harness['newDevice']>, body: Record<string, unknown>): Promise<request.Response> =>
  await request(h.app).post('/api/v1/billing/installations/enroll').send({ installationId: d.installationId, devicePublicKey: d.publicPem, store: { localStoreId: 'A', name: 'A' }, ...body })

describe('identity, ownership and devices', () => {
  it('enrollment requires a broker assertion bound to the installation and proof of the device key', async () => {
    const d = h.newDevice()
    const other = h.newDevice()
    expect((await enrollRaw(d, { assertion: h.assertion('o1', 'portal-audience-test'), deviceProof: h.deviceProof(d, 'o1') })).status).toBe(401) // wrong audience
    expect((await enrollRaw(d, { assertion: h.assertion('o1', d.installationId), deviceProof: h.deviceProof(other, 'o1') })).status).toBe(401) // key not possessed
    expect((await enrollRaw(d, { assertion: h.assertion('o1', d.installationId), deviceProof: h.deviceProof(d, 'o2') })).status).toBe(401) // proof for another owner
    expect((await enrollRaw(d, { assertion: h.assertion('o1', d.installationId, { email_verified: false }), deviceProof: h.deviceProof(d, 'o1') })).status).toBe(401)
    expect((await enrollRaw(d, { assertion: h.assertion('o1', d.installationId), deviceProof: h.deviceProof(d, 'o1') })).status).toBe(201)
  })

  it('identity assertions are one-use (replay rejected)', async () => {
    const assertion = h.assertion('o1', 'portal-audience-test')
    await request(h.app).post('/api/v1/billing/auth/owner/session').send({ assertion }).expect(201)
    await request(h.app).post('/api/v1/billing/auth/owner/session').send({ assertion }).expect(401)
  })

  it('an owner manages several stores; stores of other owners are invisible (404) and isolated', async () => {
    const a = await h.enroll(h.newDevice(), 'o1', { localStoreId: 'A', name: 'A' })
    const b = await h.enroll(h.newDevice(), 'o1', { localStoreId: 'B', name: 'B' })
    const x = await h.enroll(h.newDevice(), 'o2', { localStoreId: 'A', name: 'Other A' })
    expect(new Set([a.storeId, b.storeId, x.storeId]).size).toBe(3)
    const t1 = await h.ownerToken('o1')
    expect((await request(h.app).get('/api/v1/billing/owner/stores').set('Authorization', `Bearer ${t1}`)).body.stores).toHaveLength(2)
    expect((await request(h.app).get(`/api/v1/billing/owner/stores/${x.storeId}/subscription`).set('Authorization', `Bearer ${t1}`)).status).toBe(404)
    expect((await h.checkout(t1, x.storeId, await h.price(M(1), 1000))).status).toBe(404)
    // A device cannot be attached to a store of another owner.
    const d = h.newDevice()
    expect((await enrollRaw(d, { assertion: h.assertion('o1', d.installationId), deviceProof: h.deviceProof(d, 'o1'), store: { storeId: x.storeId } })).status).toBe(404)
  })

  it('revoked devices lose access immediately; device tokens are verified with the enrolled key', async () => {
    const d = h.newDevice()
    const { storeId } = await h.enroll(d, 'o1', { localStoreId: 'A', name: 'A' })
    const forged = h.newDevice()
    const bad = await request(h.app).get('/api/v1/billing/device/entitlement').set('Authorization', `Bearer ${h.deviceToken({ ...forged, installationId: d.installationId })}`)
    expect(bad.status).toBe(401)
    await request(h.app).delete(`/api/v1/billing/owner/stores/${storeId}/installations/${d.installationId}`).set('Authorization', `Bearer ${await h.ownerToken('o1')}`).expect(204)
    expect((await request(h.app).get('/api/v1/billing/device/entitlement').set('Authorization', `Bearer ${h.deviceToken(d)}`)).status).toBe(403)
  })

  it('device mutation tokens are one-use; plan device limits are enforced', async () => {
    const d = h.newDevice()
    await h.enroll(d, 'o1', { localStoreId: 'A', name: 'A' })
    const token = h.deviceToken(d)
    await request(h.app).post('/api/v1/billing/device/trial').set('Authorization', `Bearer ${token}`).expect(201)
    await request(h.app).post('/api/v1/billing/device/trial').set('Authorization', `Bearer ${token}`).expect(401)

    await h.price(M(1), 1000, 'tiny', { maxRegisters: 1 })
    await request(h.app).patch('/api/v1/billing/admin/settings').set('Authorization', 'Bearer test-admin-token-not-a-secret').send({ trialPlanCode: 'tiny' }).expect(200)
    const second = h.newDevice()
    const { storeId } = await h.enroll(h.newDevice(), 'o9', { localStoreId: 'Z', name: 'Z' })
    expect((await enrollRaw(second, { assertion: h.assertion('o9', second.installationId), deviceProof: h.deviceProof(second, 'o9'), store: { storeId } })).status).toBe(409)
  })

  it('administrative hold blocks even with paid coverage and a payment does not lift it', async () => {
    const d = h.newDevice()
    const { storeId } = await h.enroll(d, 'o1', { localStoreId: 'A', name: 'A' })
    const res = await h.checkout(await h.ownerToken('o1'), storeId, await h.price(M(1), 1000))
    await h.payAndNotify(res.body.checkout.params.reference, 1000)
    await request(h.app).post(`/api/v1/billing/admin/stores/${storeId}/hold`).set('Authorization', 'Bearer test-admin-token-not-a-secret').send({ hold: true, reason: 'fraud review' }).expect(204)
    expect((await h.permit(d)).claims).toMatchObject({ allowed: false, reason: 'ADMIN_HOLD' })
    expect((await request(h.app).post(`/api/v1/billing/admin/stores/${storeId}/hold`).send({ hold: false })).status).toBe(401)
  })
})

describe('scheduler', () => {
  it('works only on due tasks; concurrent workers never process the same task twice', async () => {
    h.clock.set(bog('2027-03-01T09:00:00'))
    const devices = await Promise.all(Array.from({ length: 30 }, async (_, i) => {
      const d = h.newDevice()
      await h.enroll(d, `o${i}`, { localStoreId: `S${i}`, name: `S${i}` })
      await h.activateTrial(d)
      return d
    }))
    expect(devices).toHaveLength(30)
    h.clock.set(bog('2027-03-16T09:00:00'))
    const [a, b, c] = await Promise.all([h.services.scheduler.runOnce(10), h.services.scheduler.runOnce(10), h.services.scheduler.runOnce(10)])
    // 90 due tasks (2 reminders + 1 status check per store); SKIP LOCKED gives each worker 10 distinct ones.
    expect(a.tasks + b.tasks + c.tasks).toBe(30)
    await h.drain()
    const [rows] = await h.sequelize.query('SELECT count(*)::int AS n FROM subscriptions WHERE status = \'TRIAL_EXPIRED\'')
    expect((rows as Array<{ n: number }>)[0].n).toBe(30)
    const [audit] = await h.sequelize.query('SELECT count(*)::int AS n FROM audit_log WHERE action = \'subscription.status_changed\'')
    expect((audit as Array<{ n: number }>)[0].n).toBe(30)
  })

  it('a late scheduler never extends access: the permit cuts at the deadline even if no job ran', async () => {
    h.clock.set(bog('2027-03-01T09:00:00'))
    const d = h.newDevice()
    await h.enroll(d, 'o1', { localStoreId: 'A', name: 'A' })
    await h.activateTrial(d)
    h.clock.set(bog('2027-03-20T00:00:00')) // worker was down for days
    expect((await h.permit(d)).claims).toMatchObject({ allowed: false, reason: 'TRIAL_EXPIRED' })
    await h.drain() // recovers pending work after restart
    const [rows] = await h.sequelize.query('SELECT count(*)::int AS n FROM due_tasks WHERE done_at IS NULL AND failed_at IS NULL AND run_at <= \'2027-03-20\'')
    expect((rows as Array<{ n: number }>)[0].n).toBe(0)
  })

  it('the audit log is append-only', async () => {
    await h.enroll(h.newDevice(), 'o1', { localStoreId: 'A', name: 'A' })
    await expect(h.sequelize.query('DELETE FROM audit_log')).rejects.toThrow(/append-only/)
  })
})
