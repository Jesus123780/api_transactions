import express from 'express'
import request from 'supertest'

/**
 * Legacy ride routes keep their contracts. Persistence and Wompi are mocked: no network,
 * no database, no personal data (previous tests used a real e-mail and live services).
 */
jest.mock('../../src/modules/legacy-rides/domain/userRider', () => ({
  ...jest.requireActual('../../src/modules/legacy-rides/domain/userRider'),
  findOneUserRide: jest.fn(async () => null)
}))
jest.mock('../../src/modules/legacy-rides/domain/orm/sequelize/models/Ride', () => ({ __esModule: true, default: { create: jest.fn() } }))
jest.mock('../../src/modules/legacy-rides/domain/orm/sequelize/models/users', () => ({
  __esModule: true,
  default: {
    findOne: jest.fn(async ({ where }: { where: { username: string } }) => where.username === 'taken' ? { id: 1 } : null),
    create: jest.fn(async (v: Record<string, unknown>) => ({ id: 2, ...v }))
  }
}))
jest.mock('../../src/modules/legacy-rides/domain/orm/sequelize/models/driver', () => ({ __esModule: true, default: { create: jest.fn(async (v: Record<string, unknown>) => ({ id: 3, ...v })) } }))

// eslint-disable-next-line import/first
import { legacyRouter } from '../../src/modules/legacy-rides/routes'

const app = express().use(express.json(), express.urlencoded({ extended: false })).use(legacyRouter())
const ride = { latitude: 4.79, longitude: -75.73, idUserRider: 1, email: 'rider@example.test', endLatitude: 4.83, endLongitude: -75.68, type: 'CARD', currency: 'COP' }

describe('legacy /api/v1/ride/createRide (contract preserved)', () => {
  it('400 when the user is missing', async () => {
    const res = await request(app).post('/api/v1/ride/createRide').send({ ...ride, idUserRider: null }).expect(400)
    expect(res.body.status).toBe('Failure')
    expect(res.body.response.message).toBe('user not received')
  })

  it('400 when coordinates are missing', async () => {
    const res = await request(app).post('/api/v1/ride/createRide').send({ ...ride, latitude: undefined }).expect(400)
    expect(res.body.response.message).toBe('Missing required fields')
  })

  it('400 when the e-mail is invalid', async () => {
    const res = await request(app).post('/api/v1/ride/createRide').send({ ...ride, email: '' }).expect(400)
    expect(res.body.response.message).toBe('Missing required email')
  })

  it('400 when the rider does not exist (mocked repository)', async () => {
    const res = await request(app).post('/api/v1/ride/createRide').send(ride).expect(400)
    expect(res.body.response.message).toBe('An error has occurred')
  })
})

describe('legacy /api/v1/users/user (equivalent of the removed main tests)', () => {
  const user = { username: 'new-user', email: 'user@example.test', password: 'secret' }
  it('201 creates a rider', async () => {
    const res = await request(app).post('/api/v1/users/user').send(user).expect('Content-Type', /json/).expect(201)
    expect(res.body.response.message).toBe('User rider created successfully')
  })
  it('400 when the username exists', async () => {
    const res = await request(app).post('/api/v1/users/user').send({ ...user, username: 'taken' }).expect(400)
    expect(res.body.status).toBe('Failure')
    expect(res.body.response.message).toBe('Username already exists')
  })
  it('400 when the body is missing', async () => {
    const res = await request(app).post('/api/v1/users/user').expect(400)
    expect(res.body.response.message).toBe('Missing required fields: username, email, password')
  })
  it.each(['username', 'email', 'password'] as const)('400 when %s is absent (empty strings were never rejected)', async field => {
    const { [field]: _omit, ...rest } = user
    const res = await request(app).post('/api/v1/users/user').send(rest).expect(400)
    expect(res.body.response.message).toBe(`Missing required fields: ${field}`)
  })
  it('accepts urlencoded bodies as main did', async () => {
    await request(app).post('/api/v1/users/user').type('form').send(user).expect(201)
  })
})

describe('legacy /api/v1/driver/driver (equivalent of the removed main tests)', () => {
  it('200 creates a driver', async () => {
    const res = await request(app).post('/api/v1/driver/driver').send({ ccDriver: '100', driverName: 'Driver' }).expect('Content-Type', /json/).expect(200)
    expect(res.body.driverName).toBe('Driver')
  })
  it('400 when the body is missing', async () => {
    const res = await request(app).post('/api/v1/driver/driver').expect(400)
    expect(res.body.status).toBe('Failure')
    expect(res.body.response.message).toBe('Missing required fields')
  })
})
