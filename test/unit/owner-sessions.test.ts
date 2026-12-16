import { signJws } from '../../src/shared/crypto/jws'
import { HmacOwnerSessions } from '../../src/modules/billing/infrastructure/identity/broker-identity'
import { scopeAllows } from '../../src/modules/billing/domain/owner-access'

const SECRET = 'unit-test-owner-session-secret-0123456789'
const clock = { now: () => new Date('2027-01-01T12:00:00Z') }
const sessions = new HmacOwnerSessions(SECRET, 900, 'https://billing.test', clock)
const now = Math.floor(clock.now().getTime() / 1000)
const sign = (claims: object): string => signJws({ alg: 'HS256', typ: 'JWT' }, { iss: 'https://billing.test', aud: 'billing-owner', sub: 'o1', iat: now, exp: now + 60, ...claims }, Buffer.from(SECRET))

describe('owner sessions and scopes', () => {
  it('sessions issued before scopes existed (no scp) remain FULL', () => {
    expect(sessions.verify(sign({}))).toEqual({ ownerId: 'o1', storeId: null, scope: 'FULL' })
  })
  it('a FULL session cannot carry a store, and a link scope requires one', () => {
    expect(() => sessions.verify(sign({ scp: 'FULL', sid: 's1' }))).toThrow()
    expect(() => sessions.verify(sign({ scp: 'PAY' }))).toThrow()
    expect(() => sessions.verify(sign({ scp: 'ROOT', sid: 's1' }))).toThrow()
  })
  it('restricted sessions round-trip with store and scope', () => {
    const { token } = sessions.issue('o1', { storeId: 's1', scope: 'MANAGE' })
    expect(sessions.verify(token)).toEqual({ ownerId: 'o1', storeId: 's1', scope: 'MANAGE' })
  })
  it('scope matrix', () => {
    expect([scopeAllows('PAY', 'PAY'), scopeAllows('PAY', 'MANAGE'), scopeAllows('MANAGE', 'MANAGE'), scopeAllows('FULL', 'MANAGE')]).toEqual([true, false, true, true])
  })
})
