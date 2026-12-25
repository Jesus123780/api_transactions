type Obj = Record<string, unknown>

const ref = (name: string): Obj => ({ $ref: `#/components/schemas/${name}` })
const body = (schema: Obj): Obj => ({ required: true, content: { 'application/json': { schema } } })
const ok = (description: string, schema?: Obj): Obj => ({ description, ...(schema !== undefined ? { content: { 'application/json': { schema } } } : {}) })
const err = (description: string): Obj => ok(description, ref('Error'))
const idem = { name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', minLength: 8, maxLength: 128 } }
const p = (name: string): Obj => ({ name, in: 'path', required: true, schema: { type: 'string', format: 'uuid' } })
const std = { 401: err('Authentication failed'), 404: err('Not found / not owned'), 422: err('Validation or business rule') }

/** OpenAPI 3.0 for /api/v1/billing (hand-written contract). Legacy ride routes are deprecated and not documented. */
export const buildOpenApi = (): Obj => {
  const billing: Obj = {
    openapi: '3.0.3',
    info: { title: 'api_transactions', version: '2.0.0', description: 'Store subscriptions for the POS (billing) Legacy ride endpoints (/api/v1/wompi|users|ride|driver) are deprecated, disabled by default and undocumented. Billing never syncs sales, cash, customers or inventory.' },
    tags: [
      { name: 'Public' }, { name: 'Device (POS backend)' }, { name: 'Owner portal' }, { name: 'Provider webhooks' }, { name: 'Platform admin' }
    ],
    components: {
      securitySchemes: {
        ownerSession: { type: 'http', scheme: 'bearer', description: 'HS256 owner session (15 min). From POST /auth/owner/session: FULL (every store of the owner). From POST /auth/portal-link/exchange: bound to one store with scope PAY (pay, status, receipts) or MANAGE (plus plan, renewal, registers); other stores answer 404, actions outside the scope 403.' },
        deviceToken: { type: 'http', scheme: 'bearer', description: 'EdDSA JWT signed with the installation key: iss=installationId, aud=billing, exp-iat ≤ 300 s, jti (one-use on mutations).' },
        adminToken: { type: 'http', scheme: 'bearer', description: 'Platform admin token (stored as SHA-256 in ADMIN_API_TOKEN_SHA256).' }
      },
      schemas: {
        Error: { type: 'object', properties: { error: { type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' } } } } },
        Interval: { type: 'object', required: ['unit', 'count'], properties: { unit: { type: 'string', enum: ['DAY', 'WEEK', 'MONTH'] }, count: { type: 'integer', minimum: 1 } }, description: 'Weekly WEEK×1, monthly MONTH×1, bimonthly MONTH×2, quarterly MONTH×3, semiannual MONTH×6, annual MONTH×12, biennial MONTH×24, custom any.' },
        CatalogEntry: { type: 'object', properties: { priceId: { type: 'string', format: 'uuid' }, priceCode: { type: 'string' }, planCode: { type: 'string' }, planName: { type: 'string' }, label: { type: 'string' }, frequency: { type: 'string' }, interval: ref('Interval'), amountCents: { type: 'integer' }, currency: { type: 'string' }, monthlyEquivalentCents: { type: 'integer', description: 'Informative only' }, savingsCents: { type: 'integer', nullable: true }, limits: { type: 'object' }, features: { type: 'array', items: { type: 'string' } } } },
        Access: { type: 'object', properties: { allowed: { type: 'boolean' }, status: { type: 'string', enum: ['NONE', 'TRIALING', 'ACTIVE', 'PAST_DUE', 'TRIAL_EXPIRED', 'SUSPENDED', 'CANCELED'] }, reason: { type: 'string', nullable: true, enum: ['NO_TRIAL', 'TRIAL_EXPIRED', 'UNPAID', 'PAYMENT_REVERSED', 'CANCELED', 'ADMIN_HOLD', null] }, entitledUntil: { type: 'string', format: 'date-time', nullable: true }, trialEndsAt: { type: 'string', format: 'date-time', nullable: true }, coverageEndsAt: { type: 'string', format: 'date-time', nullable: true } } },
        PermitClaims: {
          type: 'object',
          description: 'Payload of the EdDSA JWS permit (header kid → /jwks). exp = min(entitledUntil, iat + offlineMax).',
          properties: {
            typ: { type: 'string', enum: ['pos-entitlement'] },
            v: { type: 'integer' },
            iss: { type: 'string' },
            aud: { type: 'string', enum: ['pos'] },
            sub: { type: 'string', description: 'cloud storeId' },
            ins: { type: 'string', description: 'installationId' },
            seq: { type: 'integer', description: 'monotonic per store; reject lower seq (anti-rollback)' },
            iat: { type: 'integer' },
            nbf: { type: 'integer' },
            exp: { type: 'integer' },
            mode: { type: 'string', enum: ['OBSERVE', 'ENFORCE'] },
            allowed: { type: 'boolean' },
            status: { type: 'string' },
            reason: { type: 'string', nullable: true },
            entitledUntil: { type: 'string', nullable: true },
            trialEndsAt: { type: 'string', nullable: true },
            coverageEndsAt: { type: 'string', nullable: true },
            refreshAfter: { type: 'string' },
            offlineUntil: { type: 'string' },
            openOrdersGraceSeconds: { type: 'integer' },
            plan: { type: 'object' }
          }
        },
        CheckoutResult: { type: 'object', properties: { attemptId: { type: 'string' }, obligationId: { type: 'string' }, provider: { type: 'string' }, status: { type: 'string' }, amountCents: { type: 'integer' }, currency: { type: 'string' }, price: { type: 'object' }, expectedPeriod: { type: 'object', properties: { start: { type: 'string' }, end: { type: 'string' } } }, checkout: { type: 'object', properties: { kind: { type: 'string', enum: ['REDIRECT', 'INSTRUCTIONS'] }, url: { type: 'string', nullable: true }, params: { type: 'object' }, instructions: { type: 'string' } } }, expiresAt: { type: 'string' } } }
      }
    },
    paths: {
      '/api/v1/billing/plans': { get: { tags: ['Public'], summary: 'Published prices (server decides amount and duration)', responses: { 200: ok('Catalog', { type: 'object', properties: { prices: { type: 'array', items: ref('CatalogEntry') } } }) } } },
      '/api/v1/billing/jwks': { get: { tags: ['Public'], summary: 'Public keys to verify POS permits (rotation by kid)', responses: { 200: ok('JWKS') } } },
      '/api/v1/billing/auth/owner/session': { post: { tags: ['Public'], summary: 'Exchange a one-use identity-broker assertion (aud = portal) for an owner session', requestBody: body({ type: 'object', required: ['assertion'], properties: { assertion: { type: 'string' } } }), responses: { 201: ok('Session', { type: 'object', properties: { token: { type: 'string' }, expiresAt: { type: 'string' }, ownerId: { type: 'string' } } }), 401: std[401] } } },
      '/api/v1/billing/auth/portal-link/exchange': { post: { tags: ['Public'], summary: 'Exchange a one-use portal link (5 min) issued by a register for a store-bound owner session', requestBody: body({ type: 'object', required: ['code'], properties: { code: { type: 'string' } } }), responses: { 201: ok('Session', { type: 'object', properties: { token: { type: 'string' }, expiresAt: { type: 'string', format: 'date-time' }, ownerId: { type: 'string' }, storeId: { type: 'string' }, scope: { type: 'string', enum: ['PAY', 'MANAGE'] } } }), 401: err('Invalid, expired, used or revoked link'), 422: std[422] } } },
      '/api/v1/billing/installations/enroll': {
        post: {
          tags: ['Public'],
          summary: 'Bind an installation (Ed25519 device key) to a store owned by the authenticated owner',
          description: 'assertion: broker RS256 with aud = installationId. deviceProof: EdDSA JWS by the device key with iss=installationId, aud=billing-enroll, sub=assertion.sub, jti, exp-iat ≤ 300 s.',
          requestBody: body({ type: 'object', required: ['assertion', 'installationId', 'devicePublicKey', 'deviceProof', 'store'], properties: { assertion: { type: 'string' }, installationId: { type: 'string', format: 'uuid' }, devicePublicKey: { type: 'string', description: 'SPKI PEM or JWK (OKP Ed25519)' }, deviceProof: { type: 'string' }, store: { oneOf: [{ type: 'object', properties: { storeId: { type: 'string', format: 'uuid' } } }, { type: 'object', properties: { localStoreId: { type: 'string' }, name: { type: 'string' } } }] } } }),
          responses: { 201: ok('Enrolled', { type: 'object', properties: { ownerId: { type: 'string' }, storeId: { type: 'string' }, installationId: { type: 'string' } } }), 401: std[401], 404: std[404], 409: err('INSTALLATION_CONFLICT | DEVICE_LIMIT_REACHED') }
        }
      },
      '/api/v1/billing/device/trial': { post: { tags: ['Device (POS backend)'], security: [{ deviceToken: [] }], summary: 'Activate the 15-day store trial (idempotent; one per store)', responses: { 200: ok('Existing trial'), 201: ok('Trial created', { type: 'object', properties: { trial: { type: 'object', nullable: true }, created: { type: 'boolean' }, permit: { type: 'string' } } }), 401: std[401], 403: err('INSTALLATION_REVOKED') } } },
      '/api/v1/billing/device/entitlement': { get: { tags: ['Device (POS backend)'], security: [{ deviceToken: [] }], summary: 'Signed operation permit (never charges)', responses: { 200: ok('Permit', { type: 'object', properties: { permit: { type: 'string' }, claims: ref('PermitClaims') } }), 401: std[401], 403: err('INSTALLATION_REVOKED') } } },
      '/api/v1/billing/device/portal-link': { post: { tags: ['Device (POS backend)'], security: [{ deviceToken: [] }], summary: 'One-use link (5 min) that opens the owner portal for this register store. The POS decides by local role who may request MANAGE.', requestBody: body({ type: 'object', properties: { scope: { type: 'string', enum: ['PAY', 'MANAGE'], default: 'PAY' } } }), responses: { 201: ok('Link', { type: 'object', properties: { code: { type: 'string' }, url: { type: 'string', nullable: true, description: 'PORTAL_URL#link=<code> when PORTAL_URL is configured' }, expiresAt: { type: 'string', format: 'date-time' }, scope: { type: 'string' } } }), 401: std[401], 403: err('INSTALLATION_REVOKED'), 422: std[422] } } },
      '/api/v1/billing/owner/stores': { get: { tags: ['Owner portal'], security: [{ ownerSession: [] }], summary: 'Stores of the owner', responses: { 200: ok('Stores'), 401: std[401] } } },
      '/api/v1/billing/owner/stores/{storeId}/subscription': { get: { tags: ['Owner portal'], security: [{ ownerSession: [] }], parameters: [p('storeId')], summary: 'Status, trial, coverage, open obligation, next charge or end of access', responses: { 200: ok('Overview', { type: 'object', properties: { access: ref('Access') } }), ...std } } },
      '/api/v1/billing/owner/stores/{storeId}/checkout': { post: { tags: ['Owner portal'], security: [{ ownerSession: [] }], parameters: [p('storeId'), idem], summary: 'Open the single obligation of the next period and start a payment (amount from server)', requestBody: body({ type: 'object', properties: { priceId: { type: 'string', format: 'uuid' }, provider: { type: 'string', example: 'wompi' } } }), responses: { 201: ok('Checkout', ref('CheckoutResult')), 409: err('PAYMENT_IN_PROGRESS | PAYMENT_ALREADY_APPROVED'), 502: err('SIGNATURE_FAILURE (aborted, nothing created)'), ...std } } },
      '/api/v1/billing/owner/checkout-attempts/{attemptId}': { get: { tags: ['Owner portal'], security: [{ ownerSession: [] }], parameters: [p('attemptId'), { name: 'providerTransactionId', in: 'query', schema: { type: 'string' }, description: 'id from the provider redirect; verified server-side with the provider' }], summary: 'Payment result. While it is open, or refused with the link still valid, the provider is asked on demand (at most every 8 s); EXPIRED once the link ended without a transaction', responses: { 200: ok('Attempt'), 503: err('Provider unavailable'), ...std } } },
      '/api/v1/billing/owner/stores/{storeId}/price-change': {
        post: { tags: ['Owner portal'], security: [{ ownerSession: [] }], parameters: [p('storeId'), idem], summary: 'Schedule a frequency/price change at the end of the paid term', requestBody: body({ type: 'object', required: ['priceId'], properties: { priceId: { type: 'string', format: 'uuid' } } }), responses: { 202: ok('Scheduled'), 409: err('CHANGE_ALREADY_SCHEDULED | PAYMENT_IN_PROGRESS'), ...std } },
        delete: { tags: ['Owner portal'], security: [{ ownerSession: [] }], parameters: [p('storeId')], summary: 'Cancel the scheduled change', responses: { 204: ok('Canceled'), ...std } }
      },
      '/api/v1/billing/owner/stores/{storeId}/renewal': { post: { tags: ['Owner portal'], security: [{ ownerSession: [] }], parameters: [p('storeId'), idem], summary: 'Cancel (renew=false) or resume renewal; access kept until end of paid term', requestBody: body({ type: 'object', required: ['renew'], properties: { renew: { type: 'boolean' } } }), responses: { 200: ok('Updated'), ...std } } },
      '/api/v1/billing/owner/stores/{storeId}/receipts': { get: { tags: ['Owner portal'], security: [{ ownerSession: [] }], parameters: [p('storeId')], summary: 'Payment receipts (not electronic invoices)', responses: { 200: ok('Receipts'), ...std } } },
      '/api/v1/billing/owner/stores/{storeId}/installations': { get: { tags: ['Owner portal'], security: [{ ownerSession: [] }], parameters: [p('storeId')], summary: 'Devices of the store', responses: { 200: ok('Installations'), ...std } } },
      '/api/v1/billing/owner/stores/{storeId}/installations/{installationId}': { delete: { tags: ['Owner portal'], security: [{ ownerSession: [] }], parameters: [p('storeId'), p('installationId')], summary: 'Revoke a device', responses: { 204: ok('Revoked'), ...std } } },
      '/api/v1/billing/webhooks/{provider}': { post: { tags: ['Provider webhooks'], parameters: [{ name: 'provider', in: 'path', required: true, schema: { type: 'string', example: 'wompi' } }], summary: 'Provider events: signature verified, stored durably, processed asynchronously after re-querying the provider', responses: { 200: ok('Received'), 401: err('Invalid signature') } } },
      '/api/v1/billing/admin/plans': { post: { tags: ['Platform admin'], security: [{ adminToken: [] }], summary: 'Create plan (limits/features)', requestBody: body({ type: 'object', required: ['code', 'name'], properties: { code: { type: 'string' }, name: { type: 'string' }, description: { type: 'string' }, limits: { type: 'object', example: { maxRegisters: 2, maxEmployees: 10, maxBranches: 1 } }, features: { type: 'array', items: { type: 'string' } } } }), responses: { 201: ok('Plan'), 401: std[401], 422: std[422] } } },
      '/api/v1/billing/admin/plans/{planId}/prices': { post: { tags: ['Platform admin'], security: [{ adminToken: [] }], parameters: [p('planId')], summary: 'Create a versioned price (DRAFT)', requestBody: body({ type: 'object', required: ['code', 'interval', 'amountCents', 'currency', 'label'], properties: { code: { type: 'string' }, interval: ref('Interval'), amountCents: { type: 'integer' }, currency: { type: 'string', example: 'COP' }, graceDays: { type: 'integer', nullable: true }, label: { type: 'string' } } }), responses: { 201: ok('Price'), ...std } } },
      '/api/v1/billing/admin/prices/{priceId}/publish': { post: { tags: ['Platform admin'], security: [{ adminToken: [] }], parameters: [p('priceId')], summary: 'Publish a draft price', responses: { 204: ok('Published'), ...std } } },
      '/api/v1/billing/admin/prices/{priceId}/retire': { post: { tags: ['Platform admin'], security: [{ adminToken: [] }], parameters: [p('priceId')], summary: 'Retire a price (existing snapshots unaffected)', responses: { 204: ok('Retired'), ...std } } },
      '/api/v1/billing/admin/settings': {
        get: { tags: ['Platform admin'], security: [{ adminToken: [] }], summary: 'Operational settings', responses: { 200: ok('Settings') } },
        patch: { tags: ['Platform admin'], security: [{ adminToken: [] }], summary: 'Update trial days, grace, offline window, open-orders window, enforcement mode/kill switch, reminders…', requestBody: body({ type: 'object' }), responses: { 200: ok('Settings'), 422: std[422] } }
      },
      '/api/v1/billing/admin/stores/{storeId}/hold': { post: { tags: ['Platform admin'], security: [{ adminToken: [] }], parameters: [p('storeId')], summary: 'Administrative hold (independent from debt; payment does not clear it)', requestBody: body({ type: 'object', required: ['hold'], properties: { hold: { type: 'boolean' }, reason: { type: 'string' } } }), responses: { 204: ok('Updated') } } },
      '/api/v1/billing/admin/stores/{storeId}/enforcement': { put: { tags: ['Platform admin'], security: [{ adminToken: [] }], parameters: [p('storeId')], summary: 'Per-store rollout mode (OBSERVE/ENFORCE/null = default)', requestBody: body({ type: 'object', required: ['mode'], properties: { mode: { type: 'string', enum: ['OBSERVE', 'ENFORCE'], nullable: true } } }), responses: { 204: ok('Updated') } } },
      '/api/v1/billing/admin/manual-payments': { post: { tags: ['Platform admin'], security: [{ adminToken: [] }], summary: 'Confirm a manual payment (manual provider)', requestBody: body({ type: 'object', required: ['reference', 'amountCents', 'currency', 'status', 'externalRef'], properties: { reference: { type: 'string' }, amountCents: { type: 'integer' }, currency: { type: 'string' }, status: { type: 'string', enum: ['APPROVED', 'DECLINED', 'VOIDED'] }, externalRef: { type: 'string' } } }), responses: { 201: ok('Outcome') } } },
      '/api/v1/billing/admin/jobs/run': { post: { tags: ['Platform admin'], security: [{ adminToken: [] }], summary: 'Run one scheduler batch (ops / external cron fallback)', responses: { 200: ok('Batch result') } } },
      '/api/v1/billing/admin/incidents': { get: { tags: ['Platform admin'], security: [{ adminToken: [] }], summary: 'List conciliable payment incidents (excess money, reversals, unresolved attempts)', parameters: [{ name: 'status', in: 'query', schema: { type: 'string', enum: ['OPEN', 'RESOLVED'] } }, { name: 'storeId', in: 'query', schema: { type: 'string', format: 'uuid' } }, { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 500 } }], responses: { 200: ok('Incidents'), 401: std[401] } } },
      '/api/v1/billing/admin/incidents/{incidentId}/resolve': { post: { tags: ['Platform admin'], security: [{ adminToken: [] }], parameters: [p('incidentId')], summary: 'Resolve an incident once: REFUND (refund request), CREDIT_NEXT_PERIOD (exactly one period) or NO_ACTION; allowed resolutions depend on the kind', requestBody: body({ type: 'object', required: ['resolution', 'note'], properties: { resolution: { type: 'string', enum: ['REFUND', 'CREDIT_NEXT_PERIOD', 'NO_ACTION'] }, note: { type: 'string', minLength: 3, maxLength: 500 } } }), responses: { 200: ok('Resolved incident'), 401: std[401], 404: std[404], 409: err('INCIDENT_ALREADY_RESOLVED'), 422: err('RESOLUTION_NOT_ALLOWED | VALIDATION') } } },
      '/api/v1/billing/admin/payments/sync': { post: { tags: ['Platform admin'], security: [{ adminToken: [] }], summary: 'Fetch a transaction from the provider by id and apply it (lost webhook and lost browser return); idempotent', requestBody: body({ type: 'object', required: ['provider', 'providerTransactionId'], properties: { provider: { type: 'string' }, providerTransactionId: { type: 'string' } } }), responses: { 200: ok('Outcome'), 401: std[401], 422: std[422] } } }
    }
  }

  return billing
}
