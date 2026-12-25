import { createHash, timingSafeEqual } from 'node:crypto'
import { type NextFunction, type Request, type RequestHandler, type Response } from 'express'
import { ZodError } from 'zod'
import { type Logger } from '../../../../shared/logger'
import { DomainError, type DomainErrorCode } from '../../domain/errors'
import { type OwnerPrincipal } from '../../domain/owner-access'
import { type BillingRepository, type InstallationRecord } from '../../application/ports/repositories'
import { ProviderSignatureError, ProviderUnavailableError } from '../../application/ports/services'
import { type AccountService, AuthenticationError } from '../../application/use-cases/accounts'
import { WebhookRejectedError } from '../../application/use-cases/payments'

export interface AuthedRequest extends Request {
  ownerId?: string
  owner?: OwnerPrincipal
  installation?: InstallationRecord
  adminActor?: string
}

export const ah = (fn: (req: AuthedRequest, res: Response) => Promise<unknown>): RequestHandler =>
  (req, res, next) => { fn(req as AuthedRequest, res).catch(next) }

const bearer = (req: Request): string | null => {
  const h = req.headers.authorization
  if (typeof h !== 'string') return null
  const m = /^Bearer ([A-Za-z0-9._~+/=-]{10,16384})$/.exec(h)
  return m === null ? null : m[1]
}

export const requireOwner = (accounts: AccountService): RequestHandler => (req, _res, next) => {
  const token = bearer(req)
  if (token === null) { next(new AuthenticationError('missing owner token')); return }
  try {
    const principal = accounts.authenticateOwner(token)
    ;(req as AuthedRequest).owner = principal
    ;(req as AuthedRequest).ownerId = principal.ownerId
    next()
  } catch (e) { next(e) }
}

/** Device token (EdDSA, signed with the installation key). */
export const deviceAuth = (accounts: AccountService, mutating: boolean): RequestHandler => (req, res, next) => {
  const token = bearer(req)
  if (token === null) { next(new AuthenticationError('missing device token')); return }
  accounts.authenticateDevice(token, { mutating })
    .then(ins => { (req as AuthedRequest).installation = ins; next() })
    .catch(next)
}

/** Platform admin: static token compared by SHA-256 in constant time (rotate via ADMIN_API_TOKEN_SHA256). */
export const requireAdmin = (tokenSha256Hex: string): RequestHandler => {
  const expected = Buffer.from(tokenSha256Hex.toLowerCase(), 'hex')
  return (req, _res, next) => {
    const token = bearer(req)
    const got = createHash('sha256').update(token ?? '').digest()
    if (token === null || got.length !== expected.length || !timingSafeEqual(got, expected)) { next(new AuthenticationError('invalid admin token')); return }
    (req as AuthedRequest).adminActor = 'platform-admin'
    next()
  }
}

/**
 * Idempotency-Key for mutations: same key + same request → same response; same key + different
 * request → 422; concurrent duplicate → 409. Keys are scoped by actor.
 */
export const idempotent = (repo: BillingRepository): RequestHandler => (req, res, next) => {
  const key = req.header('Idempotency-Key')
  if (key === undefined || !/^[A-Za-z0-9_-]{8,128}$/.test(key)) {
    res.status(400).json({ error: { code: 'IDEMPOTENCY_KEY_REQUIRED', message: 'Idempotency-Key header (8-128 chars) is required' } })
    return
  }
  const a = req as AuthedRequest
  const actor = a.ownerId !== undefined ? `owner:${a.ownerId}` : a.installation !== undefined ? `device:${a.installation.installationId}` : `admin:${a.adminActor ?? 'anon'}`
  const hash = createHash('sha256').update(`${req.method} ${req.originalUrl}\n${JSON.stringify(req.body ?? {})}`).digest('hex')
  repo.beginIdempotent(actor, key, hash).then(r => {
    if (!r.fresh) {
      if (r.record.requestHash !== hash) { res.status(422).json({ error: { code: 'IDEMPOTENCY_KEY_REUSED', message: 'Idempotency-Key reused with a different request' } }); return }
      if (r.record.state === 'IN_PROGRESS') { res.status(409).json({ error: { code: 'REQUEST_IN_PROGRESS', message: 'request with this Idempotency-Key is in progress' } }); return }
      res.setHeader('Idempotent-Replayed', 'true')
      res.status(r.record.statusCode ?? 200).json(r.record.responseBody)
      return
    }
    const json = res.json.bind(res)
    res.json = (body: unknown) => {
      const done = res.statusCode < 500 ? repo.completeIdempotent(actor, key, res.statusCode, body) : repo.releaseIdempotent(actor, key)
      done.catch(() => {}).finally(() => json(body))
      return res
    }
    next()
  }).catch(next)
}

const STATUS: Record<DomainErrorCode, number> = {
  INVALID_INTERVAL: 422,
  INVALID_PRICE: 422,
  PRICE_NOT_AVAILABLE: 422,
  CURRENCY_NOT_SUPPORTED: 422,
  PROVIDER_NOT_AVAILABLE: 422,
  VALIDATION: 422,
  TRIAL_ALREADY_USED: 409,
  OBLIGATION_NOT_PAYABLE: 409,
  PAYMENT_IN_PROGRESS: 409,
  PAYMENT_ALREADY_APPROVED: 409,
  CHANGE_ALREADY_SCHEDULED: 409,
  INSTALLATION_CONFLICT: 409,
  PRODUCT_MISMATCH: 409,
  DEVICE_LIMIT_REACHED: 409,
  CONCURRENT_MODIFICATION: 409,
  INCIDENT_ALREADY_RESOLVED: 409,
  RESOLUTION_NOT_ALLOWED: 422,
  SUBSCRIPTION_NOT_FOUND: 404,
  STORE_NOT_FOUND: 404,
  NOT_FOUND: 404,
  NO_SCHEDULED_CHANGE: 404,
  FORBIDDEN: 403,
  INSTALLATION_REVOKED: 403
}

export const errorHandler = (logger: Logger) => (err: unknown, req: Request, res: Response, _next: NextFunction): void => {
  const send = (status: number, code: string, message: string): void => { res.status(status).json({ error: { code, message } }) }
  if (err instanceof DomainError) { send(STATUS[err.code], err.code, err.message); return }
  if (err instanceof AuthenticationError || err instanceof WebhookRejectedError) { send(401, 'UNAUTHORIZED', 'authentication failed'); return }
  if (err instanceof ZodError) { send(422, 'VALIDATION', err.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ')); return }
  if (err instanceof ProviderUnavailableError) { send(503, 'PROVIDER_UNAVAILABLE', 'payment provider unavailable; retry later'); return }
  if (err instanceof ProviderSignatureError) { logger.error('signature failure', { path: req.path }); send(502, 'SIGNATURE_FAILURE', 'operation aborted'); return }
  if ((err as { type?: string }).type === 'entity.parse.failed') { send(400, 'BAD_JSON', 'malformed JSON'); return }
  if ((err as { type?: string }).type === 'entity.too.large') { send(413, 'TOO_LARGE', 'payload too large'); return }
  logger.error('unhandled error', { path: req.path, error: err })
  send(500, 'INTERNAL', 'internal error')
}
