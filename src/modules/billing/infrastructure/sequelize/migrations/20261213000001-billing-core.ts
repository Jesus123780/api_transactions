import { type MigrationFn } from 'umzug'
import { type QueryInterface } from 'sequelize'

/**
 * Billing core schema (PostgreSQL ≥ 13).
 * Plain SQL DDL is required here: partial unique indexes, CHECK constraints and expression defaults
 * are not expressible through QueryInterface.createTable in a portable way. All statements are
 * idempotent (IF NOT EXISTS) so a partially applied migration can be re-run safely.
 */
export const up: MigrationFn<QueryInterface> = async ({ context: qi }) => {
  const q = async (sql: string): Promise<void> => { await qi.sequelize.query(sql) }

  await q(`CREATE TABLE IF NOT EXISTS billing_settings (
    key text PRIMARY KEY,
    value jsonb NOT NULL,
    updated_by text,
    updated_at timestamptz NOT NULL DEFAULT now())`)

  await q(`CREATE TABLE IF NOT EXISTS owner_accounts (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    identity_issuer text NOT NULL,
    identity_subject text NOT NULL,
    email text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT owner_identity_uq UNIQUE (identity_issuer, identity_subject))`)

  await q(`CREATE TABLE IF NOT EXISTS stores (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id uuid NOT NULL REFERENCES owner_accounts(id),
    local_store_id text NOT NULL,
    name text NOT NULL,
    admin_hold boolean NOT NULL DEFAULT false,
    admin_hold_reason text,
    enforcement_mode text CHECK (enforcement_mode IN ('OBSERVE','ENFORCE')),
    entitlement_seq bigint NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT stores_owner_local_uq UNIQUE (owner_id, local_store_id))`)

  await q(`CREATE TABLE IF NOT EXISTS installations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    installation_id text NOT NULL UNIQUE,
    store_id uuid NOT NULL REFERENCES stores(id),
    public_key_pem text NOT NULL,
    status text NOT NULL CHECK (status IN ('ACTIVE','REVOKED')),
    enrolled_at timestamptz NOT NULL DEFAULT now(),
    revoked_at timestamptz,
    last_seen_at timestamptz)`)
  await q('CREATE INDEX IF NOT EXISTS installations_store_status_idx ON installations (store_id, status)')

  await q(`CREATE TABLE IF NOT EXISTS used_token_ids (
    jti text PRIMARY KEY,
    expires_at timestamptz NOT NULL)`)
  await q('CREATE INDEX IF NOT EXISTS used_token_ids_exp_idx ON used_token_ids (expires_at)')

  await q(`CREATE TABLE IF NOT EXISTS plans (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    code text NOT NULL UNIQUE,
    name text NOT NULL,
    description text,
    entitlements jsonb NOT NULL DEFAULT '{}'::jsonb,
    status text NOT NULL CHECK (status IN ('ACTIVE','ARCHIVED')),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now())`)

  await q(`CREATE TABLE IF NOT EXISTS plan_prices (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    plan_id uuid NOT NULL REFERENCES plans(id),
    code text NOT NULL UNIQUE,
    version integer NOT NULL CHECK (version > 0),
    interval_unit text NOT NULL CHECK (interval_unit IN ('DAY','WEEK','MONTH')),
    interval_count integer NOT NULL CHECK (interval_count > 0),
    amount_cents bigint NOT NULL CHECK (amount_cents > 0),
    currency char(3) NOT NULL,
    grace_days integer CHECK (grace_days IS NULL OR grace_days BETWEEN 0 AND 60),
    label text NOT NULL,
    status text NOT NULL CHECK (status IN ('DRAFT','PUBLISHED','RETIRED')),
    published_at timestamptz,
    retired_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT plan_prices_version_uq UNIQUE (plan_id, interval_unit, interval_count, version))`)
  await q('CREATE INDEX IF NOT EXISTS plan_prices_published_idx ON plan_prices (plan_id) WHERE status = \'PUBLISHED\'')

  await q(`CREATE TABLE IF NOT EXISTS trials (
    store_id uuid PRIMARY KEY REFERENCES stores(id),
    started_at timestamptz NOT NULL,
    ends_at timestamptz NOT NULL CHECK (ends_at > started_at),
    activated_by_installation text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now())`)

  await q(`CREATE TABLE IF NOT EXISTS subscriptions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    store_id uuid NOT NULL UNIQUE REFERENCES stores(id),
    status text NOT NULL CHECK (status IN ('NONE','TRIALING','ACTIVE','PAST_DUE','TRIAL_EXPIRED','SUSPENDED','CANCELED')),
    current_price_id uuid REFERENCES plan_prices(id),
    anchor_at timestamptz,
    anchor_interval_unit text CHECK (anchor_interval_unit IN ('DAY','WEEK','MONTH')),
    anchor_interval_count integer CHECK (anchor_interval_count > 0),
    periods_since_anchor integer NOT NULL DEFAULT 0 CHECK (periods_since_anchor >= 0),
    coverage_ends_at timestamptz,
    grace_days integer NOT NULL DEFAULT 0 CHECK (grace_days >= 0),
    paid_seq integer NOT NULL DEFAULT 0 CHECK (paid_seq >= 0),
    cancel_at_period_end boolean NOT NULL DEFAULT false,
    reversed boolean NOT NULL DEFAULT false,
    version integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now())`)
  await q('CREATE INDEX IF NOT EXISTS subscriptions_coverage_idx ON subscriptions (coverage_ends_at)')

  await q(`CREATE TABLE IF NOT EXISTS scheduled_price_changes (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    subscription_id uuid NOT NULL REFERENCES subscriptions(id),
    new_price_id uuid NOT NULL REFERENCES plan_prices(id),
    effective_at timestamptz NOT NULL,
    status text NOT NULL CHECK (status IN ('PENDING','APPLIED','CANCELED')),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now())`)
  await q('CREATE UNIQUE INDEX IF NOT EXISTS scheduled_change_pending_uq ON scheduled_price_changes (subscription_id) WHERE status = \'PENDING\'')

  await q(`CREATE TABLE IF NOT EXISTS obligations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    subscription_id uuid NOT NULL REFERENCES subscriptions(id),
    seq integer NOT NULL CHECK (seq > 0),
    price_id uuid NOT NULL REFERENCES plan_prices(id),
    price_snapshot jsonb NOT NULL,
    amount_cents bigint NOT NULL CHECK (amount_cents > 0),
    currency char(3) NOT NULL,
    status text NOT NULL CHECK (status IN ('OPEN','PAID','VOIDED','REVERSED')),
    void_reason text,
    period_start_at timestamptz,
    period_end_at timestamptz,
    paid_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (period_end_at IS NULL OR period_end_at > period_start_at))`)
  // One obligation per subscription and paid period; at most one open obligation per subscription.
  await q('CREATE UNIQUE INDEX IF NOT EXISTS obligations_period_uq ON obligations (subscription_id, seq) WHERE status IN (\'OPEN\',\'PAID\',\'REVERSED\')')
  await q('CREATE UNIQUE INDEX IF NOT EXISTS obligations_open_uq ON obligations (subscription_id) WHERE status = \'OPEN\'')

  await q(`CREATE TABLE IF NOT EXISTS payment_attempts (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    obligation_id uuid NOT NULL REFERENCES obligations(id),
    store_id uuid NOT NULL REFERENCES stores(id),
    provider text NOT NULL,
    reference text NOT NULL,
    status text NOT NULL CHECK (status IN ('CREATED','PENDING','APPROVED','DECLINED','ERROR','VOIDED','EXPIRED','UNKNOWN')),
    amount_cents bigint NOT NULL CHECK (amount_cents > 0),
    currency char(3) NOT NULL,
    expires_at timestamptz NOT NULL,
    checkout jsonb NOT NULL DEFAULT '{}'::jsonb,
    last_provider_tx_id text,
    next_reconcile_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT payment_attempts_reference_uq UNIQUE (provider, reference))`)
  await q('CREATE INDEX IF NOT EXISTS payment_attempts_obligation_idx ON payment_attempts (obligation_id)')

  await q(`CREATE TABLE IF NOT EXISTS provider_transactions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    provider text NOT NULL,
    provider_tx_id text NOT NULL,
    reference text NOT NULL,
    status text NOT NULL CHECK (status IN ('PENDING','APPROVED','DECLINED','VOIDED','ERROR')),
    amount_cents bigint NOT NULL,
    currency char(3) NOT NULL,
    payment_method_type text,
    finalized_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT provider_tx_uq UNIQUE (provider, provider_tx_id))`)
  await q('CREATE INDEX IF NOT EXISTS provider_tx_reference_idx ON provider_transactions (provider, reference)')

  // Exactly-once application: one payment per obligation, one obligation per payment.
  await q(`CREATE TABLE IF NOT EXISTS payment_applications (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    obligation_id uuid NOT NULL UNIQUE REFERENCES obligations(id),
    provider_transaction_id uuid NOT NULL UNIQUE REFERENCES provider_transactions(id),
    subscription_id uuid NOT NULL REFERENCES subscriptions(id),
    period_start_at timestamptz NOT NULL,
    period_end_at timestamptz NOT NULL CHECK (period_end_at > period_start_at),
    applied_at timestamptz NOT NULL,
    reversed_at timestamptz)`)

  // Payment receipt (comprobante de pago). Not an electronic invoice.
  await q('CREATE SEQUENCE IF NOT EXISTS payment_receipt_number_seq')
  await q(`CREATE TABLE IF NOT EXISTS payment_receipts (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    receipt_number bigint NOT NULL UNIQUE DEFAULT nextval('payment_receipt_number_seq'),
    store_id uuid NOT NULL REFERENCES stores(id),
    application_id uuid NOT NULL UNIQUE REFERENCES payment_applications(id),
    amount_cents bigint NOT NULL,
    currency char(3) NOT NULL,
    provider text NOT NULL,
    provider_tx_id text NOT NULL,
    period_start_at timestamptz NOT NULL,
    period_end_at timestamptz NOT NULL,
    issued_at timestamptz NOT NULL)`)
  await q('CREATE INDEX IF NOT EXISTS payment_receipts_store_idx ON payment_receipts (store_id, issued_at DESC)')

  await q(`CREATE TABLE IF NOT EXISTS refunds (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    provider_transaction_id uuid NOT NULL UNIQUE REFERENCES provider_transactions(id),
    amount_cents bigint NOT NULL CHECK (amount_cents > 0),
    currency char(3) NOT NULL,
    reason text NOT NULL,
    status text NOT NULL CHECK (status IN ('REQUESTED','PROCESSING','COMPLETED','FAILED')),
    provider_refund_ref text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now())`)

  await q(`CREATE TABLE IF NOT EXISTS payment_incidents (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    kind text NOT NULL CHECK (kind IN ('DUPLICATE_APPROVAL','AMOUNT_MISMATCH','UNAPPLIED_PAYMENT','ORPHAN_TRANSACTION','PAYMENT_REVERSED')),
    provider_transaction_id uuid REFERENCES provider_transactions(id),
    obligation_id uuid REFERENCES obligations(id),
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','RESOLVED')),
    created_at timestamptz NOT NULL DEFAULT now(),
    resolved_at timestamptz,
    CONSTRAINT payment_incidents_uq UNIQUE (kind, provider_transaction_id))`)

  await q(`CREATE TABLE IF NOT EXISTS provider_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    provider text NOT NULL,
    event_key text NOT NULL,
    event_type text NOT NULL,
    provider_tx_id text,
    payload jsonb NOT NULL,
    received_at timestamptz NOT NULL DEFAULT now(),
    processed_at timestamptz,
    attempts integer NOT NULL DEFAULT 0,
    last_error text,
    CONSTRAINT provider_events_uq UNIQUE (provider, event_key))`)

  await q(`CREATE TABLE IF NOT EXISTS electronic_invoices (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    application_id uuid NOT NULL UNIQUE REFERENCES payment_applications(id),
    status text NOT NULL CHECK (status IN ('PENDING','ISSUED','FAILED','NOT_CONFIGURED')),
    provider text,
    external_id text,
    last_error text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now())`)

  await q(`CREATE TABLE IF NOT EXISTS credit_notes (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    electronic_invoice_id uuid NOT NULL REFERENCES electronic_invoices(id),
    refund_id uuid REFERENCES refunds(id),
    amount_cents bigint NOT NULL CHECK (amount_cents > 0),
    status text NOT NULL CHECK (status IN ('PENDING','ISSUED','FAILED')),
    external_id text,
    created_at timestamptz NOT NULL DEFAULT now())`)

  // Prepared for automatic debits with explicit, revocable consent (not used by the MVP).
  await q(`CREATE TABLE IF NOT EXISTS charge_authorizations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    store_id uuid NOT NULL REFERENCES stores(id),
    provider text NOT NULL,
    provider_source_ref text NOT NULL,
    price_id uuid NOT NULL REFERENCES plan_prices(id),
    max_amount_cents bigint NOT NULL CHECK (max_amount_cents > 0),
    interval_unit text NOT NULL CHECK (interval_unit IN ('DAY','WEEK','MONTH')),
    interval_count integer NOT NULL CHECK (interval_count > 0),
    consent_evidence jsonb NOT NULL,
    consented_at timestamptz NOT NULL,
    revoked_at timestamptz,
    status text NOT NULL CHECK (status IN ('ACTIVE','REVOKED','EXPIRED')))`)
  await q('CREATE UNIQUE INDEX IF NOT EXISTS charge_auth_active_uq ON charge_authorizations (store_id) WHERE status = \'ACTIVE\'')

  await q(`CREATE TABLE IF NOT EXISTS due_tasks (
    id bigserial PRIMARY KEY,
    kind text NOT NULL CHECK (kind IN ('SUBSCRIPTION_STATUS','REMINDER','RECONCILE_ATTEMPT','PROCESS_EVENT')),
    subject_id text NOT NULL,
    run_at timestamptz NOT NULL,
    payload jsonb NOT NULL DEFAULT '{}'::jsonb,
    attempts integer NOT NULL DEFAULT 0,
    locked_until timestamptz,
    last_error text,
    done_at timestamptz,
    failed_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT due_tasks_uq UNIQUE (kind, subject_id, run_at))`)
  // Only pending tasks are indexed: the claim query never scans finished work.
  await q('CREATE INDEX IF NOT EXISTS due_tasks_pending_idx ON due_tasks (run_at) WHERE done_at IS NULL AND failed_at IS NULL')

  await q(`CREATE TABLE IF NOT EXISTS domain_events (
    id bigserial PRIMARY KEY,
    type text NOT NULL,
    aggregate_id text NOT NULL,
    payload jsonb NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT now(),
    available_at timestamptz NOT NULL DEFAULT now(),
    locked_until timestamptz,
    attempts integer NOT NULL DEFAULT 0,
    last_error text,
    dispatched_at timestamptz)`)
  await q('CREATE INDEX IF NOT EXISTS domain_events_pending_idx ON domain_events (available_at) WHERE dispatched_at IS NULL')

  await q(`CREATE TABLE IF NOT EXISTS idempotency_keys (
    actor text NOT NULL,
    key text NOT NULL,
    request_hash text NOT NULL,
    state text NOT NULL CHECK (state IN ('IN_PROGRESS','DONE')),
    status_code integer,
    response_body jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (actor, key))`)

  await q(`CREATE TABLE IF NOT EXISTS audit_log (
    id bigserial PRIMARY KEY,
    actor_type text NOT NULL,
    actor_id text,
    action text NOT NULL,
    subject_type text NOT NULL,
    subject_id text NOT NULL,
    data jsonb NOT NULL DEFAULT '{}'::jsonb,
    at timestamptz NOT NULL DEFAULT now())`)
  await q('CREATE INDEX IF NOT EXISTS audit_log_subject_idx ON audit_log (subject_type, subject_id, at)')

  await q(`CREATE TABLE IF NOT EXISTS manual_payment_confirmations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    reference text NOT NULL,
    provider_tx_id text NOT NULL UNIQUE,
    amount_cents bigint NOT NULL CHECK (amount_cents > 0),
    currency char(3) NOT NULL,
    status text NOT NULL CHECK (status IN ('PENDING','APPROVED','DECLINED','VOIDED','ERROR')),
    confirmed_by text NOT NULL,
    confirmed_at timestamptz NOT NULL)`)

  // Operational defaults approved for the MVP. Editable through the admin API; no commercial prices are seeded.
  await q(`INSERT INTO billing_settings (key, value) VALUES
    ('trialDays', '15'), ('defaultGraceDays', '0'), ('timezone', '"America/Bogota"'),
    ('offlineMaxSeconds', '604800'), ('refreshSeconds', '3600'), ('openOrdersGraceSeconds', '7200'),
    ('enforcementModeDefault', '"OBSERVE"'), ('enforcementKillSwitch', 'false'),
    ('reminderOffsetsDays', '[3,1]'), ('checkoutExpirationMinutes', '60'),
    ('trialPlanCode', 'null'), ('reconcileWindowHours', '24')
    ON CONFLICT (key) DO NOTHING`)

  // Append-only audit trail: forbid UPDATE/DELETE at the database level.
  await q(`CREATE OR REPLACE FUNCTION audit_log_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$`)
  await q('DROP TRIGGER IF EXISTS audit_log_no_change ON audit_log')
  await q('CREATE TRIGGER audit_log_no_change BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION audit_log_immutable()')
}

/**
 * Rollback drops billing tables. Never run it against a database holding real payments:
 * the operational rollback is to disable BILLING routes/worker, not to drop data (docs/billing/MIGRATIONS.md).
 */
export const down: MigrationFn<QueryInterface> = async ({ context: qi }) => {
  if (process.env.ALLOW_DESTRUCTIVE_BILLING_ROLLBACK !== 'true') throw new Error('refusing destructive rollback (set ALLOW_DESTRUCTIVE_BILLING_ROLLBACK=true on a disposable database)')
  const tables = ['manual_payment_confirmations', 'audit_log', 'idempotency_keys', 'domain_events', 'due_tasks', 'charge_authorizations', 'credit_notes', 'electronic_invoices',
    'provider_events', 'payment_incidents', 'refunds', 'payment_receipts', 'payment_applications', 'provider_transactions', 'payment_attempts', 'obligations',
    'scheduled_price_changes', 'subscriptions', 'trials', 'plan_prices', 'plans', 'used_token_ids', 'installations', 'stores', 'owner_accounts', 'billing_settings']
  for (const t of tables) await qi.sequelize.query(`DROP TABLE IF EXISTS ${t} CASCADE`)
  await qi.sequelize.query('DROP SEQUENCE IF EXISTS payment_receipt_number_seq')
  await qi.sequelize.query('DROP FUNCTION IF EXISTS audit_log_immutable')
}
