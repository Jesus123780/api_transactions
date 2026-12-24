import express from 'express'
import request from 'supertest'
import { paymentReturnPage } from '../../src/server/payment-return'

describe('payment return page', () => {
  it('is static: never echoes the query nor claims the payment was approved', async () => {
    const res = await request(express().get('/pago', paymentReturnPage)).get('/pago?id=<script>x</script>&status=APPROVED&store=abc')
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toContain('text/html')
    expect(res.headers['cache-control']).toBe('no-store')
    expect(res.text).toContain('Estamos confirmando tu pago')
    expect(res.text).not.toMatch(/<script|APPROVED|abc/)
  })
})
